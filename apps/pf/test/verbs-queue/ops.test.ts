import { contextWork } from '@polyforge/execution';
import { checkVersionTicket, milestoneAfterCutoff } from '@polyforge/host';
const workCalls = contextWork({ versionCheck: checkVersionTicket, cutoff: milestoneAfterCutoff });
// ops.test.ts — the ops of verbs/queue called directly, as the station does
// (polyforge#286 dev.29 C2, F1): queue, queueItems, recall, memoryShow over
// a fake Cell AIHub and a fake station face, no CLI and no socket. The CLI
// faces of the same ops are judged by golden.test.ts (the Go goldens).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AihubClient, type HubAnswer, type HubExchange } from '@polyforge/hub';
import { Plan } from '@polyforge/settings';
import { asPfError } from '@polyforge/kernel';
import type { EngineRequest, EngineResponse } from '@polyforge/contract/host';
import type { OpContext } from '@polyforge/execution';
import { queueItems } from '../../src/verbs/queue/index.ts';
import { decodeMemoryMeta } from '../../src/shared/memory.ts';
import { memoryJSONWithContent } from '@polyforge/memory';
import { queue } from '@polyforge/workitem';
import { readMemory, recall } from '@polyforge/memory';

/** memory show's read: the metadata (verbatim), the body and the header's decode (pf-direct and the verb compose it). */
async function memoryShow(ctx: OpContext, input: { id: string }) {
  const { meta, body } = await readMemory(ctx, input.id);
  return { meta, body, view: decodeMemoryMeta(meta) };
}

type Answer = { status?: number; body: string; type?: string };

/** An OpContext over canned answers: hub answers by "METHOD path?query", engine likewise; every request is recorded. */
function fakeCtx(hub: Record<string, Answer>, engine: Record<string, Answer> = {}, task = '') {
  const hubSeen: string[] = [];
  const engineSeen: string[] = [];
  const client = new AihubClient('http://hub.invalid', 'k', {
    transport: {
      async send(x: HubExchange): Promise<HubAnswer> {
        const key = `${x.method} ${x.requestURI}`;
        hubSeen.push(key);
        const a = hub[key] ?? { status: 599, body: `{"code":"TEST-599","detail":"unrecorded ${key}"}` };
        return { status: a.status ?? 200, headers: { 'content-type': [a.type ?? 'application/json'] }, body: Buffer.from(a.body) };
      },
    },
  });
  const ctx: OpContext = {
    hub: client,
    engine: {
      async request(r: EngineRequest): Promise<EngineResponse> {
        const key = `${r.method} ${r.path}`;
        engineSeen.push(key);
        const a = engine[key] ?? { status: 599, body: `{"code":"TEST-599","detail":"unrecorded ${key}"}` };
        return { status: a.status ?? 200, headers: {}, body: Buffer.from(a.body) };
      },
    },
    ...workCalls, profile: '',
    identity: { user: '', step: '', task },
    env: task ? { PF_TASK_ID: task } : {},
    cwd: '/',
    now: () => new Date(0),
  };
  return { ctx, hubSeen, engineSeen };
}

const page = '{"items":[{"id":"wi_1","slug":"p#1","project":"p","status":"ready","bundle_name":"develop","content_facts":{"acceptance":false,"analysis":true,"analysis_unconfirmed":false}}],"total":1,"next_cursor":"c2"}';

test('queue: one project\'s summary page, the server body byte for byte', { timeout: 10_000 }, async () => {
  const { ctx, hubSeen } = fakeCtx({ 'GET /api/v1/work-items/summary?after=c1&limit=5&project=p&status=ready': { body: page } });
  const raw = await queue(ctx, { project: 'p', summary: true, status: 'ready', limit: 5, after: 'c1' });
  assert.equal(raw?.toString(), page);
  assert.deepEqual(hubSeen, ['GET /api/v1/work-items/summary?after=c1&limit=5&project=p&status=ready']);
});

test('queue: local refusals send nothing; a page without next_cursor after --after is refused', { timeout: 10_000 }, async () => {
  const { ctx, hubSeen } = fakeCtx({ 'GET /api/v1/work-items?after=c1&project=p': { body: '{"items":[]}' } });
  await assert.rejects(queue(ctx, { project: 'p', limit: 0 }), /^Error: queue: --limit must be 1\.\.200$/);
  await assert.rejects(queue(ctx, { project: 'p', ready: true, bundle: 'x' }), /cannot be combined with --ready/);
  await assert.rejects(queue(ctx, { project: '' }), /the op reads one project/);
  assert.deepEqual(hubSeen, []);
  await assert.rejects(queue(ctx, { project: 'p', after: 'c1' }), /^Error: queue --after: this AIHub does not page/);
  assert.deepEqual(hubSeen, ['GET /api/v1/work-items?after=c1&project=p']);
});

test('queue: an AIHub without the summary list is CORE-404 naming that cause', { timeout: 10_000 }, async () => {
  const { ctx } = fakeCtx({ 'GET /api/v1/work-items/summary?project=p': { status: 404, body: '{"code":"CORE-404","detail":"work item not found"}' } });
  const err = await queue(ctx, { project: 'p', summary: true }).then(() => null, (e: unknown) => e);
  const ae = asPfError(err);
  assert.equal(ae?.code, 'CORE-404');
  assert.match(ae!.detail, /^queue --summary: this AIHub has no work-item summary list \(GET \/api\/v1\/work-items\/summary answered "work item not found"/);
});

test('queue readable: one page naming no project, every filter, the limit and the cursor passed through, the body byte for byte', { timeout: 10_000 }, async () => {
  const summary = 'GET /api/v1/work-items/summary?after=c1&attr=x.y%3Az&bundle=develop&limit=25&status=running';
  const full = 'GET /api/v1/work-items?status=ready';
  const { ctx, hubSeen } = fakeCtx({ [summary]: { body: page }, [full]: { body: page } });
  const raw = await queue(ctx, { readable: true, summary: true, status: 'running', bundle: 'develop', attrs: ['x.y=z'], limit: 25, after: 'c1' });
  assert.equal(raw?.toString(), page);
  assert.equal((await queue(ctx, { readable: true, status: 'ready' }))?.toString(), page);
  assert.deepEqual(hubSeen, [summary, full]);
  assert.ok(hubSeen.every((k) => !k.includes('project=')), hubSeen.join('\n'));
});

test('queue readable: refused beside a project or the ready queue before anything is sent; a cursor answer without next_cursor is refused', { timeout: 10_000 }, async () => {
  const { ctx, hubSeen } = fakeCtx({ 'GET /api/v1/work-items?after=c1': { body: '{"items":[]}' } });
  await assert.rejects(queue(ctx, { readable: true, project: 'p' }), /^Error: queue: --readable cannot be combined with --project \(it reads every project the key may read\)$/);
  await assert.rejects(queue(ctx, { readable: true, ready: true }), /^Error: queue: --readable cannot be combined with --ready \(the ready queue is one project's\)$/);
  await assert.rejects(queue(ctx, { readable: true, project: 'p', ready: true, limit: 5 }), /--readable cannot be combined with --project/);
  assert.deepEqual(hubSeen, []);
  await assert.rejects(queue(ctx, { readable: true, after: 'c1' }), /^Error: queue --after: this AIHub does not page/);
  assert.deepEqual(hubSeen, ['GET /api/v1/work-items?after=c1']);
});

test('queueItems: every mapped project, a deactivated one skipped, rows marked through the facts', { timeout: 10_000 }, async () => {
  const mapping = planOf({ '/ws/a': ['p', 'gone'] });
  const { ctx, hubSeen } = fakeCtx({
    'GET /api/v1/projects/p': { body: '{"name":"p","status":"active"}' },
    'GET /api/v1/projects/gone': { body: '{"name":"gone","status":"deactivated"}' },
    'GET /api/v1/work-items/summary?project=p': { body: page },
  });
  let factsReads = 0;
  const items = await queueItems(ctx, mapping, { summary: true }, async () => {
    factsReads++;
    return { reachable: false, workflowsDir: '' };
  });
  assert.deepEqual(hubSeen, ['GET /api/v1/projects/p', 'GET /api/v1/work-items/summary?project=p', 'GET /api/v1/projects/gone']);
  assert.equal(factsReads, 1);
  assert.equal(items.length, 1);
  // the lane cannot be read (facts unreachable): it requires acceptance, the row's facts carry none
  assert.equal(items[0]!.acceptance_missing, true);
  assert.equal(items[0]!.analysis_missing, false);
});

// --mine (polyforge#286 dev.31): AIHub filters the list by the key's user and echoes the value it applied
const minePage = (mine: string | null) => page.slice(0, -1) + (mine === null ? '' : `,"mine":"${mine}"`) + '}';

test('queue --mine: each of any, reported, assigned and ran goes to AIHub as ?mine=, the echoed page byte for byte', { timeout: 10_000 }, async () => {
  for (const mine of ['any', 'reported', 'assigned', 'ran']) {
    const one = `GET /api/v1/work-items/summary?limit=25&mine=${mine}&project=p&status=ready`;
    const all = `GET /api/v1/work-items?after=c1&bundle=develop&mine=${mine}`;
    const { ctx, hubSeen } = fakeCtx({ [one]: { body: minePage(mine) }, [all]: { body: minePage(mine) } });
    assert.equal((await queue(ctx, { project: 'p', summary: true, status: 'ready', limit: 25, mine }))?.toString(), minePage(mine), mine);
    assert.equal((await queue(ctx, { readable: true, bundle: 'develop', after: 'c1', mine }))?.toString(), minePage(mine), mine);
    assert.deepEqual(hubSeen, [one, all], mine);
  }
});

test('queue --mine: an answer that does not echo it (an AIHub before the filter) or echoes another value is refused, never returned', { timeout: 10_000 }, async () => {
  const { ctx, hubSeen } = fakeCtx({
    'GET /api/v1/work-items/summary?mine=any': { body: minePage(null) },
    'GET /api/v1/work-items?mine=ran&project=p': { body: minePage('any') },
  });
  await assert.rejects(queue(ctx, { readable: true, summary: true, mine: 'any' }),
    /^Error: queue --mine: this AIHub does not filter the list by owner \(its answer does not echo mine=any: the AIHub predates the filter\) — upgrade the AIHub, or list without --mine$/);
  await assert.rejects(queue(ctx, { project: 'p', mine: 'ran' }), /^Error: queue --mine: this AIHub does not filter the list by owner \(its answer does not echo mine=ran:/);
  assert.deepEqual(hubSeen, ['GET /api/v1/work-items/summary?mine=any', 'GET /api/v1/work-items?mine=ran&project=p']);
});

test('queue --mine: a value outside the four, or beside --ready, is refused before anything is sent', { timeout: 10_000 }, async () => {
  const { ctx, hubSeen } = fakeCtx({});
  await assert.rejects(queue(ctx, { readable: true, mine: 'everyone' }), /^Error: queue: --mine must be any, reported, assigned or ran \(got "everyone"\)$/);
  await assert.rejects(queue(ctx, { readable: true, mine: '' }), /^Error: queue: --mine must be any, reported, assigned or ran \(got ""\)$/);
  await assert.rejects(queue(ctx, { project: 'p', ready: true, mine: 'any' }),
    /^Error: queue: --mine cannot be combined with --ready \(it filters the default list mode only\)$/);
  assert.deepEqual(hubSeen, []);
});

test('queueItems --mine: every mapped project\'s query carries it; a project whose answer does not echo it fails the read naming it', { timeout: 10_000 }, async () => {
  const mapping = planOf({ '/ws/a': ['p', 'q'] });
  const { ctx, hubSeen } = fakeCtx({
    'GET /api/v1/work-items?mine=assigned&project=p': { body: minePage('assigned') },
    'GET /api/v1/work-items?mine=assigned&project=q': { body: minePage(null) },
  });
  const facts = async () => ({ reachable: false, workflowsDir: '' });
  await assert.rejects(queueItems(ctx, mapping, { mine: 'assigned' }, facts), /^WrappedError: queue: project q: queue --mine: this AIHub does not filter the list by owner/);
  assert.deepEqual(hubSeen.filter((k) => k.includes('/work-items')), ['GET /api/v1/work-items?mine=assigned&project=p', 'GET /api/v1/work-items?mine=assigned&project=q']);
});

test('recall: the Cell AIHub for a session, the station task face for a task, the writer filter proven', { timeout: 10_000 }, async () => {
  const hit = '{"items":[{"id":"mem_1","type":"fact.note","writer_kind":"session"}],"total":1}';
  const s = fakeCtx({ 'GET /api/v1/memories/search?excerpt=120&limit=20&project=p&q=needle': { body: hit } });
  assert.equal((await recall(s.ctx, { project: 'p', q: 'needle' }))?.toString(), hit);
  const w = fakeCtx({ 'GET /api/v1/memories/search?excerpt=120&limit=20&project=p&q=needle&writer_kind=step': { body: hit } });
  await assert.rejects(recall(w.ctx, { project: 'p', q: 'needle', writerKind: 'step' }), /did not apply the --writer-kind step filter \(memory mem_1 is not a step write\)/);
  const t = fakeCtx({}, { 'GET /task/memories/search?limit=20&match=&project=p&q=needle&tags=&type=': { body: hit } }, 'tsk_1');
  assert.equal((await recall(t.ctx, { project: 'p', q: 'needle' }))?.toString(), hit);
  assert.deepEqual(t.hubSeen, []);
  await assert.rejects(recall(t.ctx, { project: 'p', q: '' }), /a query is required inside a task/);
});

test('memoryShow: metadata verbatim, the body, the header decode; --json adds one content member', { timeout: 10_000 }, async () => {
  const meta = '{"id":"mem_1","type":"fact.note","title":null,"writer_kind":"step","writer_details":{"step":"code","n":2,"x":""},"content_len":5} \n';
  const { ctx, hubSeen } = fakeCtx({
    'GET /api/v1/memories/mem_1': { body: meta },
    'GET /api/v1/memories/mem_1?format=content': { body: 'a<b\n', type: 'text/markdown' },
  });
  const shown = await memoryShow(ctx, { id: 'mem_1' });
  assert.deepEqual(hubSeen, ['GET /api/v1/memories/mem_1', 'GET /api/v1/memories/mem_1?format=content']);
  assert.equal(shown.meta?.toString(), meta.trimEnd()); // the JSON value, as Go's json.RawMessage holds it
  assert.equal(shown.body.toString(), 'a<b\n');
  assert.equal(shown.view.writer_kind, 'step');
  assert.equal(memoryJSONWithContent(shown.meta, shown.body).toString(), meta.trimEnd().slice(0, -1) + ',"content":"a\\u003cb\\n"}');
  const t = fakeCtx({}, { 'GET /task/memories/mem_1': { body: JSON.stringify({ meta: JSON.parse(meta), content: 'body' }) } }, 'tsk_1');
  const viaTask = await memoryShow(t.ctx, { id: 'mem_1' });
  assert.equal(viaTask.body.toString(), 'body');
  assert.equal(viaTask.view.id, 'mem_1');
});

/** A mapping plan from {workspace: projects}. */
function planOf(ws: Record<string, string[]>): Plan {
  return Plan.build(Object.entries(ws).map(([workspace, projects]) => ({ workspace, projects })));
}
