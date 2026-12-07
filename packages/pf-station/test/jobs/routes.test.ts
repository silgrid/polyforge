// routes (polyforge#286 dev.29 E2): the job-control routes — Go routes.go submitRoute/adoptRoute/resumePausedRoute/
// pauseRoute/wrapRoute/closeJob over the real Router, the runtime through a fake RuntimeFacade. Go tests ported by
// name (route-level halves; the runtime's own verdicts are scripted): placement_test.go, adopt_route_test.go,
// resume_paused_route_test.go, close_during_claim_test.go, restart_queue_test.go (the submit's models validation and
// the submit_rejected event), w350_exec_disabled_test.go (resume and submit), owner_routes_test.go (the route table).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { PfError } from '@polyforge/pf-core/errors';
import { AihubError, AihubTransportError } from '@polyforge/pf-core/aihub';
import { ErrClaimClosed } from '@polyforge/pf-engine/runtime/core';
import type { runtime } from '@polyforge/pf-engine/seams';
import { JOBS_ROUTES, recordSubmitRejected, announceRestart, warnMissingClones } from '../../src/jobs/index.ts';
import { T, bench, benchCell, fakeEngine, jobInfo, json, tempDir } from './fakes.ts';

const adoptInfo: runtime.AdoptInfo = {
  work_item_id: 'wi_reg',
  source_work_item: 'wi_exported',
  lane: 'demo-bundle',
  bound_lane: '',
  head: 'a'.repeat(40),
  current_step: 'build',
  workflow_status: 'running',
  steps_done: null,
  task_refs: null,
  wip_refs: null,
};

/** A bench whose dispatch takes every entry and settles it with outcome (null = the claim's hub call answered). */
function claimingBench(outcome: unknown = null) {
  const cell = benchCell();
  cell.queue.onDispatch = () => ({ outcome });
  return { cell, b: bench(cell) };
}

// --- the route table (owner_routes_test.go TestNoOwnerWaiveOrRewindRoute)

test('TestNoOwnerWaiveOrRewindRoute: the eight job rows are served, no waive or rewind row exists', T, async () => {
  const { b } = claimingBench();
  for (const p of ['/jobs/wi_x/waive', '/jobs/wi_x/rewind']) assert.equal((await b.call('POST', p, {})).status, 404, p);
  const served = b.router.routes().map((r) => `${r.scope} ${r.method} ${r.path}`);
  for (const r of JOBS_ROUTES) assert.ok(served.includes(`cell ${r.method} ${r.path}`), `${r.method} ${r.path}`);
  assert.equal(JOBS_ROUTES.length, 8);
});

// --- claim (submit)

test('a submit whose dispatch claims answers state claimed with the placement; the entry carries priority, models and origin', T, async (t) => {
  const ws = await tempDir(t);
  const { cell, b } = claimingBench();
  cell.state.ws.set('proj', ws);
  cell.hub.put({ id: 'wi_p', slug: 'proj#7', project: 'proj', status: 'ready' });
  cell.hub.raw.set('/api/v1/work-items/wi_p', {});
  cell.hub.raw.set('/api/v1/projects/proj', { repos: [{ name: 'ra' }, { name: 'rb' }] });
  for (const name of ['ra', 'rb']) await mkdir(join(ws, '.repo', name, '.git'), { recursive: true });
  const r = await b.call('POST', '/jobs/wi_p/claim', { priority: 'high', models: [' pi:p/a ', 'claude:p/b'], origin: { owner: 'u_1' } });
  assert.equal(r.status, 200);
  // TestSubmitAnswerStatesPlacement: machine id, the claim's own landing path (the slug's path name), no missing_repos
  assert.deepEqual(json(r), { accepted: true, work_item_id: 'wi_p', state: 'claimed', machine_id: 'mach-1', capsule_path: join(ws, 'capsules', 'proj-7') });
  assert.deepEqual(cell.queue.enqueued, [{ workItemID: 'wi_p', priority: 'high', models: ['pi:p/a', 'claude:p/b'], origin: { kind: 'chat', owner: 'u_1' } }]);
  assert.equal(cell.state.admitting, 0, 'the admitting reservation is released');
  assert.deepEqual(cell.rt.called('checkBundle'), []);
});

test('TestSubmitAnswerWarnsMissingClonesStillAccepted / TestSubmitAnswerCloneSetInventoryElseProjectRepos', T, async (t) => {
  const ws = await tempDir(t);
  const { cell, b } = claimingBench();
  cell.state.ws.set('proj', ws);
  cell.hub.raw.set('/api/v1/projects/proj', { repos: [{ name: 'rb' }, { name: 'ra' }] });
  await mkdir(join(ws, '.repo', 'ra', '.git'), { recursive: true });
  cell.hub.put({ id: 'wi_m', project: 'proj', status: 'ready' });
  cell.hub.raw.set('/api/v1/work-items/wi_m', { repo_inventory: [] });
  const m = json(await b.call('POST', '/jobs/wi_m/claim', { priority: 'normal' }));
  assert.equal(m.accepted, true);
  assert.deepEqual(m.missing_repos, ['rb']);
  // a declared inventory is exactly the check set; without one every project repo is checked (sorted)
  await mkdir(join(ws, 'empty'), { recursive: true });
  cell.state.ws.set('proj', join(ws, 'empty'));
  cell.hub.put({ id: 'wi_inv', project: 'proj', status: 'ready' });
  cell.hub.raw.set('/api/v1/work-items/wi_inv', { repo_inventory: [{ name: 'ra' }] });
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_inv/claim', {})).missing_repos, ['ra']);
  cell.hub.put({ id: 'wi_all', project: 'proj', status: 'ready' });
  cell.hub.raw.set('/api/v1/work-items/wi_all', {});
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_all/claim', {})).missing_repos, ['ra', 'rb']);
  // a queued answer carries the warning too (no placement otherwise)
  cell.queue.onDispatch = () => 'keep';
  cell.hub.put({ id: 'wi_q', project: 'proj', status: 'ready' });
  cell.hub.raw.set('/api/v1/work-items/wi_q', {});
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_q/claim', {})), {
    accepted: true,
    work_item_id: 'wi_q',
    state: 'queued',
    queued_reason: 'waiting for a free execution slot',
    missing_repos: ['ra', 'rb'],
  });
});

test('TestSubmitAnswerProbeUnresolvedNoPlacement: an unreadable work item is accepted with no placement fields', T, async () => {
  const { cell, b } = claimingBench();
  cell.hub.failWith = new AihubTransportError('dial: connection refused');
  const r = await b.call('POST', '/jobs/wi_u/claim', { priority: 'normal' });
  assert.deepEqual(json(r), { accepted: true, work_item_id: 'wi_u', state: 'claimed' });
  assert.deepEqual(cell.rt.called('loadWorkspace'), []);
});

test('TestSubmitUnmappedRefusalUnchanged: the runtime\'s DAEMON-412 refusal is answered verbatim before any enqueue', T, async () => {
  const { cell, b } = claimingBench();
  cell.hub.put({ id: 'wi_x', project: 'proj', status: 'ready' });
  const want =
    'project "proj" is not in the [workspace] mapping of this machine — the claim is refused before any capsule is created; add the project to a [workspace."<path>"] section in the config (`pf doctor` checks the mapping)';
  cell.rt.loadWorkspaceImpl = async () => {
    throw new PfError('DAEMON-412', want);
  };
  const r = await b.call('POST', '/jobs/wi_x/claim', { priority: 'normal' });
  assert.equal(r.status, 412);
  assert.deepEqual(json(r), { code: 'DAEMON-412', detail: want });
  assert.equal(cell.queue.enqueued.length, 0);
  // polyforge#175: the bundle check refuses the same way
  cell.rt.loadWorkspaceImpl = async () => null;
  cell.hub.put({ id: 'wi_b', project: 'proj', status: 'ready', bundle_name: 'gone' });
  cell.rt.checkBundleImpl = async () => {
    throw new PfError('DAEMON-414', 'the lane gone is not installed');
  };
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_b/claim', {})), { code: 'DAEMON-414', detail: 'the lane gone is not installed' });
  assert.deepEqual(cell.rt.called('checkBundle'), [['wi_b', 'proj', 'gone']]);
});

test('TestSubmitModelsPersistedAndValidated (route half): every malformed list is DAEMON-400, the kept list is normalized', T, async () => {
  const cell = benchCell();
  const b = bench(cell);
  for (const bad of ['[]', '["pi:a",""]', '["pi:a","pi:a"]', '["pi:a"," pi:a "]', '["p/a"]', '["codex:a"]', '["claude:"]']) {
    const r = await b.call('POST', '/jobs/wi_q_models/claim', undefined, { raw: `{"models":${bad}}` });
    assert.equal(r.status, 400, bad);
    assert.match(json(r).detail, /^models: /, bad);
  }
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_q_models/claim', undefined, { raw: '{"models":[" pi:p/a ","claude:p/b"]}' })).state, 'queued');
  assert.deepEqual(cell.queue.enqueued[0]!.models, ['pi:p/a', 'claude:p/b']);
  const typed = await b.call('POST', '/jobs/wi_q_models/claim', undefined, { raw: '{"priority":3}' });
  assert.deepEqual(json(typed), { code: 'DAEMON-400', detail: 'body: json: cannot unmarshal number into Go struct field .priority of type string' });
});

test('a submit\'s outcomes: hub unreachable and shutdown deferral answer queued, a closed claim 409, another refusal verbatim', T, async () => {
  const cases: [unknown, unknown][] = [
    [new PfError('DAEMON-503', 'aihub could not be reached'), { accepted: true, work_item_id: 'wi_o', state: 'queued', queued_reason: 'aihub could not be reached; the claim is retried with backoff' }],
    [new PfError('DAEMON-410', 'wi_o: the daemon is shutting down; the start is deferred'), { accepted: true, work_item_id: 'wi_o', state: 'queued', queued_reason: 'the daemon is shutting down; the claim replays at its next start' }],
    [new Error('runtime: claim wi_o: ' + ErrClaimClosed.message, { cause: ErrClaimClosed }), { code: 'DAEMON-409', detail: 'runtime: claim wi_o: ' + ErrClaimClosed.message }],
    [new PfError('CORE-409', 'NOT_CLAIMABLE: held elsewhere'), { code: 'CORE-409', detail: 'NOT_CLAIMABLE: held elsewhere' }],
    [new Error('boom'), { code: 'DAEMON-500', detail: 'boom' }],
  ];
  for (const [outcome, want] of cases) {
    const { b } = claimingBench(outcome);
    assert.deepEqual(json(await b.call('POST', '/jobs/wi_o/claim', {})), want);
  }
});

test('a submit\'s admission: shutting down 410, draining and disabled 409, a paused job is no active run, a failed persist 500', T, async () => {
  const cell = benchCell();
  const b = bench(cell);
  cell.state.shuttingDown = true;
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_a/claim', {})), { code: 'DAEMON-410', detail: 'daemon is shutting down (DAEMON-410)' });
  cell.state.shuttingDown = false;
  cell.state.drain = new PfError('DAEMON-409', 'this Cell is draining for a pending connection rotation (k2)');
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_a/claim', {})).detail, 'this Cell is draining for a pending connection rotation (k2)');
  cell.state.drain = null;
  cell.state.disabled = new PfError('DAEMON-409', 'execution is disabled on this Cell: no model source — nothing was started; queries, cancel and running work go on');
  // TestW350DisabledCellRefusesSpawnResumeAndSubmit (the submit and the resume)
  assert.match(json(await b.call('POST', '/jobs/wi_new/claim', {})).detail, /^execution is disabled on this Cell: no model source/);
  assert.match(json(await b.call('POST', '/jobs/wi_held/resume-paused', {})).detail, /^execution is disabled on this Cell: no model source/);
  cell.state.disabled = null;
  assert.equal(cell.queue.enqueued.length, 0);
  // a RETAINED paused job is not an active run: the submit flows on
  cell.rt.jobs.set('wi_pz', jobInfo({ workItem: 'wi_pz', state: 'paused' }));
  assert.equal(json(await b.call('POST', '/jobs/wi_pz/claim', {})).state, 'queued');
  cell.queue.enqueueErr = new Error('disk full');
  cell.queue.pending = [];
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_pz/claim', {})), { code: 'DAEMON-500', detail: 'submit queue could not be persisted: disk full' });
  assert.equal(cell.queue.waits.size, 0, 'the waiter of a failed persist is dropped');
  assert.equal(cell.state.admitting, 0);
});

test('a drain that becomes pending between the checks refuses the submit and drops its waiter', T, async () => {
  const cell = benchCell();
  const b = bench(cell);
  let calls = 0;
  cell.drainRefusal = () => (++calls >= 2 ? new PfError('DAEMON-409', 'draining now') : null);
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_d/claim', {})), { code: 'DAEMON-409', detail: 'draining now' });
  assert.equal(cell.queue.waits.size, 0);
  assert.equal(cell.queue.enqueued.length, 0);
});

test('a submit whose caller hangs up is abandoned: the waiter is dropped, the dispatch rejects with the signal', T, async () => {
  const cell = benchCell();
  cell.queue.onDispatch = () => 'hold';
  const b = bench(cell);
  const ac = new AbortController();
  const pending = b.call('POST', '/jobs/wi_h/claim', {}, { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 20));
  ac.abort(new Error('hung up'));
  await assert.rejects(pending, /hung up/);
});

test('claim {"resume": true}: the blocked resume starts in place, a hub-unreachable start is deferred to the queue', T, async () => {
  const cell = benchCell();
  const b = bench(cell);
  cell.state.drain = new PfError('DAEMON-409', 'draining'); // a resume is not refused by a drain
  const ok = await b.call('POST', '/jobs/wi_r/claim', { resume: true, origin: { owner: 'u_2' } });
  assert.deepEqual(json(ok), { resumed: true, work_item_id: 'wi_r' });
  const [signal, wi, opts] = cell.rt.called('start')[0]! as [AbortSignal, string, runtime.StartOpts];
  assert.equal(signal, cell.runSignal(), 'the Cell\'s run signal, never the request\'s');
  assert.equal(wi, 'wi_r');
  assert.deepEqual(opts, { origin: { kind: 'chat', owner: 'u_2' } });
  assert.deepEqual(cell.hub.gets, ['wi_r'], 'a resume skips the probe');
  cell.rt.startImpl = async () => {
    throw new PfError('DAEMON-503', 'aihub unreachable');
  };
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_r/claim', { resume: true })), { resumed: true, work_item_id: 'wi_r', deferred: true });
  assert.equal(cell.queue.enqueued.length, 1);
  assert.equal(cell.queue.waits.size, 0, 'a deferred resume arms no waiter');
  cell.queue.pending = [];
  cell.rt.startImpl = async () => {
    throw new Error('runtime: ' + ErrClaimClosed.message, { cause: ErrClaimClosed });
  };
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_r/claim', { resume: true })), { code: 'DAEMON-409', detail: 'runtime: ' + ErrClaimClosed.message });
  cell.rt.startImpl = async () => {
    throw new PfError('DAEMON-518', 'sealed head mismatch');
  };
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_r/claim', { resume: true })), { code: 'DAEMON-518', detail: 'sealed head mismatch' });
});

// --- adopt (adopt_route_test.go)

test('TestAdoptRouteStagesAQueuedRegistrationTicket: the staged chain\'s info is the answer', T, async () => {
  const cell = benchCell();
  cell.hub.put({ id: 'wi_reg', project: 'workstation', status: 'ready' });
  cell.rt.stageAdoptImpl = async () => adoptInfo;
  const b = bench(cell);
  const r = await b.call('POST', '/jobs/wi_reg/adopt', { bundle: '/tmp/chain.bundle' });
  assert.equal(r.status, 200);
  assert.deepEqual(json(r), adoptInfo);
  const [item, bundle] = cell.rt.called('stageAdopt')[0]! as [{ id: string }, string];
  assert.equal(item.id, 'wi_reg');
  assert.equal(bundle, '/tmp/chain.bundle');
  assert.deepEqual(cell.rt.called('loadWorkspace'), [['workstation']]);
});

test('TestAdoptRouteRefusals: not queued → ADOPT_NOT_IN_PREPARATION, unknown → CORE-404 passed through, no bundle → 400', T, async () => {
  const cell = benchCell();
  cell.hub.put({ id: 'wi_run', project: 'p', status: 'running' });
  cell.hub.put({ id: 'wi_q', project: 'p', status: 'ready' });
  const b = bench(cell);
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_run/adopt', { bundle: '/b' })), {
    code: 'DAEMON-409',
    detail: 'adopt into wi_run refused: it is running at aihub — a capsule chain is adopted only by a registration ticket in preparation (draft, needs_owner or ready) that was never claimed',
    extra: { reason: 'ADOPT_NOT_IN_PREPARATION' },
  });
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_gone/adopt', { bundle: '/b' })), { code: 'CORE-404', detail: 'work item wi_gone not found' });
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_q/adopt', { bundle: '' })), { code: 'DAEMON-400', detail: 'adopt: the request names no bundle' });
  cell.hub.failWith = new AihubError('CORE-500', 'db down');
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_q/adopt', { bundle: '/b' })), {
    code: 'DAEMON-503',
    detail: 'adopt: the work item wi_q could not be read at aihub (nothing staged; retry later): CORE-500: db down',
  });
  assert.equal(cell.rt.called('stageAdopt').length, 0);
});

test('TestAdoptRouteRefusesATicketThisDaemonHolds: a live job or a queued claim here → ADOPT_NOT_IN_PREPARATION naming the hold', T, async () => {
  const cell = benchCell();
  cell.hub.put({ id: 'wi_live', project: 'p', status: 'ready' });
  cell.hub.put({ id: 'wi_wait', project: 'p', status: 'ready' });
  cell.rt.jobs.set('wi_live', jobInfo({ workItem: 'wi_live' }));
  cell.queue.pending.push({ workItemID: 'wi_wait', priority: '', models: null, origin: { kind: 'chat' } });
  const b = bench(cell);
  for (const wi of ['wi_live', 'wi_wait']) {
    const r = json(await b.call('POST', `/jobs/${wi}/adopt`, { bundle: '/b' }));
    assert.equal(r.extra.reason, 'ADOPT_NOT_IN_PREPARATION');
    assert.match(r.detail, /this daemon holds it or has its claim queued/);
  }
  assert.equal(cell.rt.called('stageAdopt').length, 0);
});

test('TestAdoptRouteStepOriginRefused: a step token never reaches the adopt route', T, async () => {
  const cell = benchCell();
  cell.hub.put({ id: 'wi_reg', project: 'p', status: 'ready' });
  const b = bench(cell);
  const r = await b.call('POST', '/jobs/wi_reg/adopt', { bundle: '/b' }, { bearer: 'Bearer ' + b.mint({ kind: 'step', wi: 'wi_other' }) });
  assert.equal(r.status, 403);
  assert.equal(json(r).code, 'DAEMON-403');
  assert.equal(cell.rt.called('stageAdopt').length, 0);
});

// --- resume-paused (resume_paused_route_test.go: the runtime's verdicts scripted, the route's mapping real)

test('TestResumePausedRoute*: the runtime\'s outcome is the answer, its refusal the envelope', T, async () => {
  const cell = benchCell();
  const b = bench(cell);
  const refusals: [string, PfError][] = [
    ['TestResumePausedRouteUnknownWI', new PfError('DAEMON-404', 'no paused record of wi_not_here on this daemon')],
    ['TestResumePausedRouteFlagNotCleared', new PfError('DAEMON-409', 'wi_flag is paused by its operator (clean_pause)')],
    ['TestResumePausedRouteMissingCapsuleBlocks', new PfError('DAEMON-409', 'capsule missing at /ws/capsules/wi_gone')],
    ['TestResumePausedRouteAttachTransportIs503', new PfError('DAEMON-503', 'session attach: dial tcp 127.0.0.1:1: connect: connection refused')],
  ];
  for (const [name, err] of refusals) {
    cell.rt.resumePausedImpl = async () => {
      throw err;
    };
    const r = await b.call('POST', '/jobs/wi_x/resume-paused', {});
    assert.equal(r.status, err.httpStatus, name);
    assert.deepEqual(json(r), err.toAPIError(), name);
  }
  for (const [name, outcome, resumed] of [
    ['TestResumePausedRouteIdempotentWhileRunning (first)', 'attached', true],
    ['TestResumePausedRouteIdempotentWhileRunning (second)', 'already_live', false],
    ['TestResumePausedRouteClosedByRecovery', 'closed', false],
    ['parked', 'parked', false],
  ] as const) {
    cell.rt.resumePausedImpl = async () => outcome;
    assert.deepEqual(json(await b.call('POST', '/jobs/wi_x/resume-paused', {})), { resumed, work_item_id: 'wi_x', outcome }, name);
  }
  // the slug spelling resumes the canonical record, noted as an alias; the Cell's run signal carries it
  cell.hub.put({ id: 'wi_can', slug: 'proj#3', project: 'proj', status: 'paused' });
  cell.rt.resumePausedImpl = async () => 'attached';
  assert.equal(json(await b.call('POST', '/jobs/proj%233/resume-paused', {})).work_item_id, 'wi_can');
  const last = cell.rt.called('resumePaused').at(-1)!;
  assert.equal(last[0], cell.runSignal());
  assert.equal(last[1], 'wi_can');
  assert.equal(cell.rt.aliases.get('proj#3'), 'wi_can');
  cell.state.shuttingDown = true;
  assert.equal((await b.call('POST', '/jobs/wi_x/resume-paused', {})).status, 410);
});

// --- pause / wrap (routes.go closeJob)

test('pause and wrap seal through the runtime\'s stop, the monitor\'s suppression armed first', T, async () => {
  const cell = benchCell();
  cell.rt.jobs.set('wi_c', jobInfo({ workItem: 'wi_c', slug: 'proj#4' }));
  const order: string[] = [];
  const markClosing = cell.obs.markClosing.bind(cell.obs);
  cell.obs.markClosing = (wi) => {
    order.push('mark ' + wi);
    markClosing(wi);
  };
  cell.rt.stopImpl = async (wi, reason) => void order.push(`stop ${wi} ${reason}`);
  const b = bench(cell);
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_c/wrap', {})), { work_item_id: 'wi_c', slug: 'proj#4', outcome: 'sealed', reason: 'wrapped' });
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_c/wrap', { reason: 'fail' })), { code: 'DAEMON-400', detail: 'unknown wrap reason: fail' });
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_c/pause')), { work_item_id: 'wi_c', slug: 'proj#4', outcome: 'sealed', reason: 'paused' });
  assert.deepEqual(order, ['mark wi_c', 'stop wi_c wrapped', 'mark wi_c', 'stop wi_c paused']);
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_c/wrap', { reason: 'later' })), { code: 'DAEMON-400', detail: 'unknown wrap reason: later' });
  // a repeat pause of a retained, settled paused job is the graceful idempotency answer
  cell.rt.jobs.set('wi_c', jobInfo({ workItem: 'wi_c', slug: 'proj#4', state: 'paused', stopReason: 'paused', pauseSettled: true }));
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_c/pause')), { work_item_id: 'wi_c', slug: 'proj#4', outcome: 'already_paused', status: 'paused' });
  assert.equal(order.length, 4);
});

test('a repeat pause of a paused job whose pause has not settled goes through the runtime\'s stop (S3)', T, async () => {
  const cell = benchCell();
  cell.rt.jobs.set('wi_u', jobInfo({ workItem: 'wi_u', slug: 'proj#5', state: 'paused', stopReason: 'paused' }));
  const b = bench(cell);
  // the stop settles it (replays the SessionEnd(paused) that never landed): still the idempotency answer
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_u/pause')), { work_item_id: 'wi_u', slug: 'proj#5', outcome: 'already_paused', status: 'paused' });
  assert.deepEqual(cell.rt.called('stop'), [['wi_u', 'paused']]);
  // a replay the hub does not answer is the stop's own error, the record left as it was
  cell.rt.stopImpl = async () => {
    throw new PfError('DAEMON-503', 'wi_u: pending pause replay failed (the record stays paused, its pause still pending): boom');
  };
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_u/pause')), {
    code: 'DAEMON-503',
    detail: 'wi_u: pending pause replay failed (the record stays paused, its pause still pending): boom',
  });
  assert.equal(cell.rt.called('stop').length, 2);
});

test('a close without a local job: parked 409, terminal at the hub already_terminal, else 404', T, async () => {
  const cell = benchCell();
  cell.hub.put({ id: 'wi_blk', project: 'p', status: 'parked' });
  cell.hub.put({ id: 'wi_done', project: 'p', status: 'canceled' });
  cell.hub.put({ id: 'wi_else', project: 'p', status: 'running' });
  const b = bench(cell);
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_blk/wrap', {})), {
    code: 'DAEMON-409',
    detail:
      "the work item is parked (an incomplete result, or a pause that landed while its claim was still materializing — see its claim_paused_ended_blocked event) — the owner's moves are `pf resume <id>` for another round, `pf resume <id> --replan` for a new direction or `pf cancel <id>` to abandon; there is no completed run to wrap",
  });
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_done/pause')), { work_item_id: 'wi_done', outcome: 'already_terminal', status: 'canceled' });
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_else/wrap', {})), { code: 'DAEMON-404', detail: 'no local job for wi_else on this daemon' });
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_nohub/wrap', {})), { code: 'DAEMON-404', detail: 'no local job for wi_nohub on this daemon' });
  assert.equal(cell.rt.called('stop').length, 0);
});

test('a close the runtime answers "no active job" is graceful; any other refusal is its envelope', T, async () => {
  const cell = benchCell();
  cell.rt.jobs.set('wi_g', jobInfo({ workItem: 'wi_g', slug: 's#1' }));
  const b = bench(cell);
  cell.rt.stopImpl = async () => {
    throw new Error('runtime: no active job wi_g');
  };
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_g/wrap', {})), { work_item_id: 'wi_g', slug: 's#1', outcome: 'already_terminal' });
  cell.rt.stopImpl = async () => {
    throw new PfError('DAEMON-409', 'the close is parked: the agent tree did not come down');
  };
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_g/wrap', {})), { code: 'DAEMON-409', detail: 'the close is parked: the agent tree did not come down' });
  cell.rt.stopImpl = async () => {
    throw new Error('disk on fire');
  };
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_g/pause')), { code: 'DAEMON-500', detail: 'disk on fire' });
});

test('TestCloseDuringClaimHubCallGetsTheFinalAnswer: a close of a work item still on its claim queues behind it, then seals', T, async () => {
  const cell = benchCell();
  cell.hub.put({ id: 'wi_close_claiming', project: 'p', status: 'ready' });
  cell.rt.busySet.add('wi_close_claiming');
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  cell.rt.stopImpl = async () => released;
  const b = bench(cell);
  let answered = false;
  const wrap = b.call('POST', '/jobs/wi_close_claiming/wrap', {}).then((r) => ((answered = true), r));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(answered, false, 'the wrap answered while the claim\'s hub call hangs');
  release();
  assert.deepEqual(json(await wrap), { work_item_id: 'wi_close_claiming', outcome: 'sealed', reason: 'wrapped' });
  // the operation it queued behind left no job here, and the runtime says so: the no-job answer
  cell.rt.stopImpl = async () => {
    throw new Error('no active job wi_close_claiming');
  };
  cell.hub.put({ id: 'wi_close_claiming', project: 'p', status: 'done' });
  assert.deepEqual(json(await b.call('POST', '/jobs/wi_close_claiming/wrap', {})), { work_item_id: 'wi_close_claiming', outcome: 'already_terminal', status: 'done' });
});

test('a slug spelling closes the canonical job', T, async () => {
  const cell = benchCell();
  cell.hub.put({ id: 'wi_s', slug: 'proj#9', project: 'proj', status: 'running' });
  cell.rt.jobs.set('wi_s', jobInfo({ workItem: 'wi_s', slug: 'proj#9' }));
  const b = bench(cell);
  assert.equal(json(await b.call('POST', '/jobs/proj%239/pause')).work_item_id, 'wi_s');
  assert.deepEqual(cell.rt.called('stop'), [['wi_s', 'paused']]);
});

// --- restart signals and the auto-claim warning (restartsignal.go, placement.go warnMissingClones)

test('TestSubmitRejectedRecordedAsEvent (event half): submit_rejected carries the error, its code, the time and the origin', T, async () => {
  const cell = benchCell();
  await recordSubmitRejected(cell, { workItemID: 'wi_q_rejected', submittedAt: new Date('2026-12-04T01:02:03.456Z'), origin: { kind: 'auto' } }, new PfError('CORE-409', 'NOT_CLAIMABLE: held elsewhere'));
  await recordSubmitRejected(cell, { workItemID: 'wi_plain', submittedAt: new Date('2026-12-04T01:02:03Z'), origin: { kind: '' } }, new Error('boom'));
  assert.deepEqual(cell.obs.appended, [
    {
      wi: 'wi_q_rejected',
      kind: 'submit_rejected',
      body: { error: 'CORE-409: NOT_CLAIMABLE: held elsewhere', submitted_at: '2026-12-04T01:02:03.456Z', code: 'CORE-409', origin: { kind: 'auto' } },
    },
    { wi: 'wi_plain', kind: 'submit_rejected', body: { error: 'boom', submitted_at: '2026-12-04T01:02:03Z' } },
  ]);
  cell.rt.jobs.set('wi_1', jobInfo({ workItem: 'wi_1', state: 'paused' }));
  cell.rt.jobs.set('wi_2', jobInfo({ workItem: 'wi_2', state: 'running' }));
  await announceRestart(cell);
  assert.deepEqual(cell.obs.appended.slice(2), [
    { wi: 'wi_1', kind: 'daemon_restarted', body: { state: 'paused' } },
    { wi: 'wi_2', kind: 'daemon_restarted', body: { state: 'running' } },
  ]);
});

test('warnMissingClones: one line naming the missing clones of an auto claim; a failed read is silent', T, async (t) => {
  const ws = await tempDir(t);
  const cell = benchCell();
  cell.state.ws.set('proj', ws);
  cell.hub.put({ id: 'wi_auto', project: 'proj', status: 'ready' });
  cell.hub.raw.set('/api/v1/work-items/wi_auto', { repo_inventory: [{ name: 'rb' }, { name: 'ra' }] });
  const lines: string[] = [];
  await warnMissingClones(cell, 'wi_auto', fakeEngine(), (l) => lines.push(l));
  await warnMissingClones(cell, 'wi_unknown', fakeEngine(), (l) => lines.push(l));
  assert.deepEqual(lines, ['daemon: auto claim wi_auto: no local clone under .repo/ for repo(s) ra, rb — the claim clones fresh\n']);
});

test('a pause while the wrap step runs is refused: the work item is wrapping up; the wrap close still goes through', T, async (t) => {
  const dir = await tempDir(t);
  const lane = join(dir, 'workflows', 'demo');
  await mkdir(join(lane, 'steps'), { recursive: true });
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(dir, 'capsule.json'), JSON.stringify({ work_item_id: 'wi_w', capsule_id: 'c', project: 'proj', bundle_name: 'demo', created_at: 't' }));
  await writeFile(join(lane, 'workflow.yaml'), 'contract: 1\nname: demo\ndescription: test lane demo\nsteps:\n  - id: build\n  - id: wrap\n    wrap: true\n');
  for (const id of ['build', 'wrap']) await writeFile(join(lane, 'steps', id + '.md'), `---\nname: ${id}\ndescription: test definition ${id}\n---\n\nRun ${id}.\n`);
  await mkdir(join(dir, 'runtime-state'), { recursive: true });
  const exec = (current: string) => writeFile(join(dir, 'runtime-state', 'execution.json'), JSON.stringify({ current_step: current, workflow_status: 'running', steps: {} }));
  const cell = benchCell();
  cell.rt.jobs.set('wi_w', jobInfo({ workItem: 'wi_w', slug: 'proj#9', capsuleDir: dir }));
  cell.rt.stopImpl = async () => {};
  const b = bench(cell);
  await exec('wrap');
  const r = json(await b.call('POST', '/jobs/wi_w/pause'));
  assert.equal(r.code, 'DAEMON-409');
  assert.match(String(r.detail), /proj#9 is wrapping up .*pf wrap proj#9/);
  assert.deepEqual(cell.rt.called('stop'), []);
  await exec('build');
  assert.equal(json(await b.call('POST', '/jobs/wi_w/pause')).outcome, 'sealed');
  await exec('wrap');
  assert.equal(json(await b.call('POST', '/jobs/wi_w/wrap', {})).outcome, 'sealed');
});
