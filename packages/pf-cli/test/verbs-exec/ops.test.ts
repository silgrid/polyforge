// ops.test.ts — the C5 ops and station routes over a fake EngineTransport and
// a fake AIHub transport (polyforge#286 dev.29 C5): the request shapes the Go
// DaemonClient tests pin (daemon_test.go TestDaemonClientSubmitFamilyRoundtrip,
// TestDaemonClientAnswerRoundtrip, TestDaemonClientStatusRoundtrip — run-0
// recordings the replay cannot drive), the answer op's park door and wake,
// override's local checks, and the read ops the station calls directly (F1).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AihubClient, type HubExchange } from '@polyforge/pf-core/aihub';
import { cli as cliT, decode } from '@polyforge/pf-core/contract';
import { asPfError, PfError } from '@polyforge/pf-core/errors';
import type { EngineRequest, EngineResponse, EngineTransport, OpContext } from '../../src/kernel/op.ts';
import { answer, opsStatus, override, overrideRequest, ParkError, resume, taskList, taskShow } from '../../src/verbs/exec/index.ts';
import * as d from '../../src/verbs/exec/daemon.ts';

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}
type Reply = { status: number; body: string };

/** An engine that answers by "METHOD path" from a queue per key and records every request. */
function fakeEngine(replies: Record<string, Reply[]>): EngineTransport & { seen: Seen[] } {
  const seen: Seen[] = [];
  return {
    seen,
    async request(req: EngineRequest): Promise<EngineResponse> {
      seen.push({ method: req.method, path: req.path, headers: { ...(req.headers ?? {}) }, body: req.body ? Buffer.from(req.body).toString('utf8') : '' });
      const r = replies[`${req.method} ${req.path}`]?.shift();
      if (!r) return { status: 404, headers: {}, body: Buffer.from('404 page not found\n') };
      return { status: r.status, headers: { 'content-type': 'application/json' }, body: Buffer.from(r.body) };
    },
  };
}

/** An AIHub client whose exchanges a table answers (by "METHOD /api/v1/…"), recording them. */
function fakeHub(replies: Record<string, Reply[]>): { hub: AihubClient; seen: Seen[] } {
  const seen: Seen[] = [];
  const hub = new AihubClient('http://pf-daemon/aihub', '', {
    transport: {
      async send(x: HubExchange) {
        const path = Buffer.from(x.requestURI, 'latin1').toString('utf8').replace(/^\/aihub/, '');
        seen.push({ method: x.method, path, headers: {}, body: x.body ? x.body.toString('utf8') : '' });
        const r = replies[`${x.method} ${path}`]?.shift() ?? { status: 404, body: '{"code":"CORE-404","detail":"no such"}' };
        return { status: r.status, headers: { 'content-type': ['application/json'] }, body: Buffer.from(r.body) };
      },
    },
  });
  return { hub, seen };
}

function ctxOf(engine: EngineTransport, hub: AihubClient, user = ''): OpContext {
  return { hub, engine, profile: '', identity: { user, step: '', task: '' }, env: {}, cwd: '/', now: () => new Date('2026-12-04T00:00:00Z') };
}

const ok = (body: unknown): Reply => ({ status: 200, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('claim: priority as given, models only when set, origin only with a user (Go ClaimWithModels; SubmitFamilyRoundtrip)', { timeout: 10_000 }, async () => {
  const e = fakeEngine({ 'POST /jobs/wi_abc/claim': [ok({ accepted: true, work_item_id: 'wi_abc' }), ok({})], 'POST /jobs/p%232/claim': [ok({})] });
  const raw = await d.claim(e, 'wi_abc', 'high', null, '');
  assert.equal(e.seen[0]!.body, '{"priority":"high"}');
  assert.equal(e.seen[0]!.headers['Content-Type'], 'application/json');
  const sr = decode(cliT.SubmitResponse, raw.toString());
  assert.ok(sr.accepted && sr.work_item_id === 'wi_abc');
  await d.claim(e, 'wi_abc', '', ['pi:a', 'claude:b'], 'usr_1');
  assert.equal(e.seen[1]!.body, '{"models":["pi:a","claude:b"],"origin":{"owner":"usr_1"},"priority":"normal"}');
  await d.claim(e, 'p#2', 'low', [], '');
  assert.equal(e.seen[2]!.path, '/jobs/p%232/claim');
  assert.equal(e.seen[2]!.body, '{"priority":"low"}');
});

test('answerRoute: the payload is the body (two fields), the answerer rides it alone (no X-PF-User, dev.30 D11); a wake carries the origin (AnswerRoundtrip)', { timeout: 10_000 }, async () => {
  const e = fakeEngine({ 'POST /jobs/wi_abc/answer': [ok({ applied: true, delivered: true }), ok({})] });
  await d.answerRoute(e, 'wi_abc', { answer_text: 'yes, proceed', answered_by: 'usr_9' }, 'usr_owner');
  assert.equal(e.seen[0]!.body, '{"answer_text":"yes, proceed","answered_by":"usr_9"}');
  assert.equal(e.seen[0]!.headers['X-PF-User'], undefined);
  await d.answerRoute(e, 'wi_abc', { answer_text: 'go', answered_by: 'usr_9', wake: 'paused' }, 'usr_owner');
  assert.equal(e.seen[1]!.body, '{"answer_text":"go","answered_by":"usr_9","wake":"paused","origin":{"owner":"usr_owner"}}');
});

test('opsStatus: GET /status, the body raw (StatusRoundtrip)', { timeout: 10_000 }, async () => {
  const body = '{"machine_id":"m1","auto":false,"workspaces":["/srv/pf-ws","/srv/pf-ws2"],"shutting_down":false,"jobs":[],"queue":{"pending":0,"running":0,"max_concurrent":2}}';
  const e = fakeEngine({ 'GET /status': [ok(body)] });
  const raw = await opsStatus(ctxOf(e, fakeHub({}).hub), undefined);
  assert.equal(raw.toString(), body);
  const s = decode(cliT.StatusResponse, raw.toString());
  assert.deepEqual([s.machine_id, s.auto, s.queue.max_concurrent, s.workspaces], ['m1', false, 2, ['/srv/pf-ws', '/srv/pf-ws2']]);
});

test('answer op: a reply is relayed once; the answerer defaults to the caller; local checks refuse before any request', { timeout: 10_000 }, async () => {
  const e = fakeEngine({ 'POST /jobs/wi_abc/answer': [ok({ status: 'accepted', kind: 'reply', step: 'fix', spawn_n: 2, delivered: true })] });
  const { hub, seen } = fakeHub({});
  const res = await answer(ctxOf(e, hub, 'usr_9'), { wi: 'wi_abc', text: 'yes' });
  assert.equal(res.ack.delivered, true);
  assert.equal(e.seen[0]!.body, '{"answer_text":"yes","answered_by":"usr_9"}');
  assert.equal(e.seen[0]!.headers['X-PF-User'], undefined);
  assert.equal(seen.length, 0);
  await assert.rejects(answer(ctxOf(e, hub, 'usr_9'), { wi: 'wi_abc', text: '' }), /^Error: answer: --text is required$/);
  await assert.rejects(answer(ctxOf(e, hub, ''), { wi: 'wi_abc', text: 'x' }), /answered_by identity required/);
  assert.equal(e.seen.length, 1);
});

test('answer op: a parked work item — the door with the caller key, then the wake naming the park', { timeout: 10_000 }, async () => {
  for (const [park, door] of [['parked', 'POST /api/v1/work-items/wi_abc/resume-parked'], ['paused', 'PATCH /api/v1/work-items/wi_abc']] as const) {
    const e = fakeEngine({ 'POST /jobs/wi_abc/answer': [ok({ status: 'parked', park }), ok({ status: 'accepted', disposition: 'wake', wake: park })] });
    const { hub, seen } = fakeHub({ [door]: [ok({ id: 'wi_abc' })] });
    const res = await answer(ctxOf(e, hub, 'usr_1'), { wi: 'wi_abc', text: 'go on' });
    assert.equal(seen.length, 1);
    assert.equal(`${seen[0]!.method} ${seen[0]!.path}`, door);
    assert.equal(seen[0]!.body, park === 'parked' ? '{"to":"ready"}' : '{"clean_pause":false}');
    assert.equal(e.seen.length, 2);
    assert.equal(e.seen[1]!.body, `{"answer_text":"go on","answered_by":"usr_1","wake":"${park}","origin":{"owner":"usr_1"}}`);
    assert.equal(res.ack.disposition, 'wake');
  }
});

test('resume op: a parked work item — the hub\'s resume-parked door with the caller\'s key, then the station\'s claim; any other is refused untouched', { timeout: 10_000 }, async () => {
  const wi = (status: string) => ok({ id: 'wi_abc', slug: 'app#7', project: 'app', status });
  const e = fakeEngine({ 'POST /jobs/wi_abc/claim': [ok({ claimed: true })] });
  const { hub, seen } = fakeHub({ 'GET /api/v1/work-items/wi_abc': [wi('parked'), wi('parked')], 'POST /api/v1/work-items/wi_abc/resume-parked': [ok({ id: 'wi_abc' })] });
  const res = await resume(ctxOf(e, hub, 'usr_1'), { id: 'wi_abc' });
  assert.deepEqual([res.name, res.deferred], ['app#7', false]);
  assert.deepEqual(seen.map(x => `${x.method} ${x.path}`), ['GET /api/v1/work-items/wi_abc', 'GET /api/v1/work-items/wi_abc', 'POST /api/v1/work-items/wi_abc/resume-parked']);
  assert.equal(seen[2]!.body, '{"to":"ready"}');
  assert.deepEqual(e.seen.map(x => [`${x.method} ${x.path}`, x.body]), [['POST /jobs/wi_abc/claim', '{"origin":{"owner":"usr_1"},"resume":true}']]);

  const deferred = fakeEngine({ 'POST /jobs/wi_abc/claim': [ok({ deferred: true })] });
  const h2 = fakeHub({ 'GET /api/v1/work-items/wi_abc': [wi('parked'), wi('parked')], 'POST /api/v1/work-items/wi_abc/resume-parked': [ok({})] });
  assert.equal((await resume(ctxOf(deferred, h2.hub, 'usr_1'), { id: 'wi_abc' })).deferred, true);

  const idle = fakeEngine({});
  const h3 = fakeHub({ 'GET /api/v1/work-items/wi_abc': [wi('ready'), wi('ready')] });
  await assert.rejects(resume(ctxOf(idle, h3.hub, 'usr_1'), { id: 'wi_abc' }), /^Error: resume: app#7 is ready, not parked: nothing was changed$/);
  assert.deepEqual(h3.seen.map(x => x.method), ['GET', 'GET']);
  assert.equal(idle.seen.length, 0);
});

test('answer op: WAKE_BY_CLAIM — a parked work item held elsewhere is claimed here, then the words go to its running step', { timeout: 10_000 }, async () => {
  const byClaim = { status: 409, body: '{"code":"DAEMON-409","detail":"no scene here","extra":{"reason":"WAKE_BY_CLAIM"}}' };
  const wi = ok({ id: 'wi_abc', slug: 'app#7', project: 'app', status: 'parked' });
  const e = fakeEngine({
    'POST /jobs/wi_abc/answer': [byClaim, { status: 409, body: '{"code":"DAEMON-409","detail":"no live driver for work item wi_abc: retry in a moment"}' },
      ok({ status: 'accepted', kind: 'message', step: 'fix', spawn_n: 1, delivered: true })],
    'POST /jobs/wi_abc/claim': [ok({ claimed: true })],
  });
  const { hub, seen } = fakeHub({ 'GET /api/v1/work-items/wi_abc': [wi, wi], 'POST /api/v1/work-items/wi_abc/resume-parked': [ok({ id: 'wi_abc' })] });
  const res = await answer(ctxOf(e, hub, 'usr_1'), { wi: 'wi_abc', text: 'go on' });
  assert.equal(res.continued, 'app#7 continues: claimed here over its parked capsule');
  assert.equal(res.ack.delivered, true);
  assert.deepEqual(seen.map(x => `${x.method} ${x.path}`), ['GET /api/v1/work-items/wi_abc', 'GET /api/v1/work-items/wi_abc', 'POST /api/v1/work-items/wi_abc/resume-parked']);
  assert.deepEqual(e.seen.map(x => `${x.method} ${x.path}`), ['POST /jobs/wi_abc/answer', 'POST /jobs/wi_abc/claim', 'POST /jobs/wi_abc/answer', 'POST /jobs/wi_abc/answer']);

  // a park whose agent could not start is claimed the same way once the owner fixed the cause
  const cannot = { status: 409, body: '{"code":"DAEMON-409","detail":"cannot start","extra":{"reason":"WAKE_CANNOT_START"}}' };
  const e1 = fakeEngine({ 'POST /jobs/wi_abc/answer': [cannot, ok({ status: 'accepted', kind: 'message', step: 'fix', spawn_n: 2, delivered: true })], 'POST /jobs/wi_abc/claim': [ok({ claimed: true })] });
  const h1 = fakeHub({ 'GET /api/v1/work-items/wi_abc': [wi, wi], 'POST /api/v1/work-items/wi_abc/resume-parked': [ok({ id: 'wi_abc' })] });
  assert.equal((await answer(ctxOf(e1, h1.hub, 'usr_1'), { wi: 'wi_abc', text: 'fixed the models' })).ack.delivered, true);
  assert.deepEqual(e1.seen.map(x => x.path), ['/jobs/wi_abc/answer', '/jobs/wi_abc/claim', '/jobs/wi_abc/answer']);

  // a paused one this machine holds no session of: clean_pause cleared, the holder is elsewhere, the words unrecorded
  const p = ok({ id: 'wi_abc', slug: 'app#7', project: 'app', status: 'paused' });
  const e2 = fakeEngine({ 'POST /jobs/wi_abc/answer': [byClaim], 'GET /status': [ok({})], 'POST /jobs/wi_abc/resume-paused': [{ status: 404, body: '{"code":"DAEMON-404","detail":"no paused session"}' }] });
  const h2 = fakeHub({ 'GET /api/v1/work-items/wi_abc': [p, p], 'PATCH /api/v1/work-items/wi_abc': [ok({})] });
  const r2 = await answer(ctxOf(e2, h2.hub, 'usr_1'), { wi: 'wi_abc', text: 'go on' });
  assert.equal(r2.raw, null);
  assert.match(r2.continued ?? '', /does not hold the paused session/);
  assert.equal(h2.seen.at(-1)!.body, '{"clean_pause":false}');
});

test('answer op: --accept-lost-work is a parked work item\'s, refused on any other before anything is sent; it rides the door', { timeout: 10_000 }, async () => {
  const ready = ok({ id: 'wi_abc', slug: 'app#7', status: 'ready' });
  const e = fakeEngine({});
  await assert.rejects(answer(ctxOf(e, fakeHub({ 'GET /api/v1/work-items/wi_abc': [ready] }).hub, 'u'), { wi: 'wi_abc', text: 'x', acceptLostWork: true }),
    /^Error: answer: --accept-lost-work applies only to a parked work item; app#7 is ready$/);
  assert.equal(e.seen.length, 0);
  const parked = ok({ id: 'wi_abc', slug: 'app#7', status: 'parked' });
  const e2 = fakeEngine({ 'POST /jobs/wi_abc/answer': [ok({ status: 'parked', park: 'parked' }), ok({ status: 'accepted', disposition: 'wake', wake: 'step' })] });
  const h2 = fakeHub({ 'GET /api/v1/work-items/wi_abc': [parked], 'POST /api/v1/work-items/wi_abc/resume-parked': [ok({ id: 'wi_abc', attrs: {} })] });
  await answer(ctxOf(e2, h2.hub, 'u'), { wi: 'wi_abc', text: 'x', acceptLostWork: true });
  assert.equal(h2.seen[1]!.body, '{"to":"ready","accept_lost_work":true}');
  const h3 = fakeHub({ 'GET /api/v1/work-items/wi_abc': [parked], 'POST /api/v1/work-items/wi_abc/resume-parked': [ok({ id: 'wi_abc', attrs: { parked_seal: { head: 'h' } } })] });
  const e3 = fakeEngine({ 'POST /jobs/wi_abc/answer': [ok({ status: 'parked', park: 'parked' })] });
  const err = await answer(ctxOf(e3, h3.hub, 'u'), { wi: 'wi_abc', text: 'x', acceptLostWork: true }).then(() => null, (x: unknown) => x);
  assert.ok(err instanceof ParkError && /did not clear the parked seal/.test((err.cause as Error).message));
});

test('answer op: a refused door records nothing (ParkError door, the refusal its cause); a failed wake is ParkError wake', { timeout: 10_000 }, async () => {
  const e1 = fakeEngine({ 'POST /jobs/wi_abc/answer': [ok({ status: 'parked', park: 'parked' })] });
  const h1 = fakeHub({ 'POST /api/v1/work-items/wi_abc/resume-parked': [{ status: 403, body: '{"code":"AUTH-403","detail":"not yours"}' }] });
  const err1 = await answer(ctxOf(e1, h1.hub, 'u'), { wi: 'wi_abc', text: 'x' }).then(() => null, (e: unknown) => e);
  assert.ok(err1 instanceof ParkError && err1.stage === 'door');
  assert.equal(err1.message, 'answer: wi_abc is parked; opening its door was refused, so nothing was recorded:');
  assert.equal(asPfError(err1.cause)?.code, 'AUTH-403');
  assert.equal(e1.seen.length, 1);

  const e2 = fakeEngine({ 'POST /jobs/wi_abc/answer': [ok({ status: 'parked', park: 'weird' })] });
  const err2 = await answer(ctxOf(e2, fakeHub({}).hub, 'u'), { wi: 'wi_abc', text: 'x' }).then(() => null, (e: unknown) => e);
  assert.ok(err2 instanceof ParkError);
  assert.equal((err2.cause as Error).message, 'answer: the daemon named an unknown park "weird" of wi_abc');

  const e3 = fakeEngine({ 'POST /jobs/wi_abc/answer': [ok({ status: 'parked', park: 'paused' }), { status: 409, body: '{"code":"DAEMON-409","detail":"busy"}' }] });
  const h3 = fakeHub({ 'PATCH /api/v1/work-items/wi_abc': [ok({})] });
  const err3 = await answer(ctxOf(e3, h3.hub, 'u'), { wi: 'wi_abc', text: 'x' }).then(() => null, (e: unknown) => e);
  assert.ok(err3 instanceof ParkError && err3.stage === 'wake');
  assert.equal(err3.message, "answer: wi_abc's paused door is open, but the wake did not complete:");
  assert.equal(asPfError(err3.cause)?.code, 'DAEMON-409');
});

test('overrideRequest: Go verbs_override.go checks and the one change it builds', { timeout: 10_000 }, () => {
  assert.equal(overrideRequest({ wi: 'w' }, 'u'), null);
  assert.throws(() => overrideRequest({ wi: 'w', skip: true }, 'u'), /^Error: override: --step is required for every action$/);
  assert.throws(() => overrideRequest({ wi: 'w', step: 's', skip: true, unskip: true }, 'u'), /exactly one action per call/);
  assert.throws(() => overrideRequest({ wi: 'w', step: 's', models: 'no-prefix' }, 'u'), { message: 'override: --models: "no-prefix" needs a harness prefix (pi:… or claude:…)' });
  assert.throws(() => overrideRequest({ wi: 'w', step: 's', param: '=x' }, 'u'), /^Error: override: --param takes <name>=<value>, got "=x"$/);
  assert.deepEqual(overrideRequest({ wi: 'w', step: 's', param: 'image=a=b' }, 'u'), { step: 's', operator: 'u', param: { name: 'image', value: 'a=b' } });
  assert.deepEqual(overrideRequest({ wi: 'w', step: 's', unskip: true, by: 'op' }, 'u'), { step: 's', operator: 'op', skip: false });
  assert.deepEqual(overrideRequest({ wi: 'w', step: 's', models: ' pi:a , claude:b' }, ''), { step: 's', operator: '', models: ['pi:a', 'claude:b'] });
});

test('override op: the view reads GET overrides; a change POSTs it, the operator in the body alone (no X-PF-User, dev.30 D11)', { timeout: 10_000 }, async () => {
  const e = fakeEngine({ 'GET /jobs/wi_1/overrides': [ok({ work_item: 'wi_1', posture: 'preparation', steps: [] })], 'POST /jobs/wi_1/overrides': [ok({ changed: true })] });
  const view = await override(ctxOf(e, fakeHub({}).hub), { wi: 'wi_1' });
  assert.equal(view.kind, 'view');
  const write = await override(ctxOf(e, fakeHub({}).hub), { wi: 'wi_1', step: 'review', clearParam: 'flag' });
  assert.equal(write.kind, 'write');
  assert.equal(e.seen[1]!.body, '{"step":"review","clear_param":"flag"}');
  assert.equal(e.seen[1]!.headers['X-PF-User'], undefined);
});

test('taskList / taskShow: the routed Cell\'s list and one task, raw; a refusal is the PfError', { timeout: 10_000 }, async () => {
  const e = fakeEngine({
    'GET /task/list': [ok('{"tasks":[]}')],
    'GET /task/show/task_1': [ok('{"id":"task_1"}')],
    'GET /task/show/a%2Fb': [{ status: 404, body: '{"code":"DAEMON-404","detail":"no such task"}' }],
  });
  const hub = fakeHub({}).hub;
  assert.equal((await taskList(ctxOf(e, hub), undefined)).toString(), '{"tasks":[]}');
  assert.equal((await taskShow(ctxOf(e, hub), { id: 'task_1' })).toString(), '{"id":"task_1"}');
  const err = await taskShow(ctxOf(e, hub), { id: 'a/b' }).then(() => null, (x: unknown) => x);
  assert.ok(err instanceof PfError && err.code === 'DAEMON-404');
});

test('opsConfig / pull / drain / wrap / pause / resume-paused bodies (Go struct shapes)', { timeout: 10_000 }, async () => {
  const e = fakeEngine({
    'POST /ops/config': [ok({})],
    'POST /ops/pull': [ok({}), ok({})],
    'POST /ops/drain': [ok({})],
    'POST /jobs/w/wrap': [ok({})],
    'POST /jobs/w/pause': [ok({})],
    'POST /jobs/w/resume-paused': [ok({ resumed: true, work_item_id: 'w', outcome: 'attached' }), ok('not json')],
  });
  await d.pull(e, '');
  await d.opsConfig(e, { max: 3 });
  await d.drain(e, { upgrade: true, force: false });
  await d.wrap(e, 'w', '');
  await d.pause(e, 'w');
  const res = await d.resumePaused(e, 'w', '');
  assert.deepEqual(e.seen.map((s) => s.body), ['{}', '{"max":3}', '{"upgrade":true,"force":false}', '{"reason":"wrap"}', '', '{}']);
  assert.equal(e.seen[4]!.headers['Content-Type'], undefined);
  assert.equal(res.outcome, 'attached');
  await assert.rejects(d.resumePaused(e, 'w', 'u'), /^WrappedError: decode the resume-paused answer: /);
  assert.equal(e.seen[6]!.body, '{"origin":{"owner":"u"}}');
  await d.pull(e, 'alpha');
  assert.equal(e.seen[7]!.body, '{"project":"alpha"}');
});

test('ops usage: end-session names every caller the AIHub admits — admin, maintainer, or a writer operating the holder machine', { timeout: 10_000 }, async () => {
  const { opsVerb } = await import('../../src/verbs/exec/verbs_daemon.ts');
  const line = opsVerb.usage.split('\n').find((l) => l.startsWith('pf ops end-session '))!;
  assert.match(line, /# admin\/maintainer, or a project writer operating the holder's machine: force-end a stuck holder's session/);
});
