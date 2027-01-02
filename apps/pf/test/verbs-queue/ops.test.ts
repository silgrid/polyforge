import { stationCarrier as workCalls } from '@polyforge/execution';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AihubClient, type HubAnswer, type HubExchange } from '@polyforge/hub';
import { Plan } from '@polyforge/settings';
import type { EngineRequest, EngineResponse } from '@polyforge/contract/host';
import type { OpContext } from '@polyforge/execution';
import { queueItems } from '../../src/verbs/queue/index.ts';
import { decodeMemoryMeta, memoryJSONWithContent, readMemory, recall } from '@polyforge/memory';
import { fakeStation, noIndex, runPf, scratch } from '../helpers.ts';
import { queue } from '@polyforge/workitem';

async function memoryShow(ctx: OpContext, input: { id: string }) {
  const { meta, body } = await readMemory(ctx, input.id);
  return { meta, body, view: decodeMemoryMeta(meta) };
}

type Answer = { status?: number; body: string; type?: string };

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

const page = '{"items":[{"id":"wi_1","slug":"p#1","project":"p","status":"ready","bundle_name":"develop","content_facts":{"acceptance":false,"analysis":true}}],"total":1,"next_cursor":"c2"}';

test('queue: one project\'s summary page, the server body byte for byte', { timeout: 10_000 }, async () => {
  const { ctx, hubSeen } = fakeCtx({ 'GET /api/v1/work-items/summary?after=c1&limit=5&project=p&status=ready': { body: page } });
  const raw = await queue(ctx, { project: 'p', summary: true, status: 'ready', limit: 5, after: 'c1' });
  assert.equal(raw?.toString(), page);
  await assert.rejects(queue(ctx, { project: '' }), /the op reads one project/);
  assert.deepEqual(hubSeen, ['GET /api/v1/work-items/summary?after=c1&limit=5&project=p&status=ready']);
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
    return { reachable: false, laneRoots: null };
  });
  assert.deepEqual(hubSeen, ['GET /api/v1/projects/p', 'GET /api/v1/work-items/summary?project=p', 'GET /api/v1/projects/gone']);
  assert.equal(factsReads, 1);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.acceptance_missing, true);
  assert.equal(items[0]!.analysis_missing, false);
});

const minePage = (mine: string) => page.slice(0, -1) + `,"mine":"${mine}"}`;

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

test('queueItems --mine: every mapped project\'s query carries it', { timeout: 10_000 }, async () => {
  const mapping = planOf({ '/ws/a': ['p', 'q'] });
  const { ctx, hubSeen } = fakeCtx({
    'GET /api/v1/work-items?mine=assigned&project=p': { body: minePage('assigned') },
    'GET /api/v1/work-items?mine=assigned&project=q': { body: minePage('assigned') },
  });
  const facts = async () => ({ reachable: false, laneRoots: null });
  assert.equal((await queueItems(ctx, mapping, { mine: 'assigned' }, facts)).length, 2);
  assert.deepEqual(hubSeen.filter((k) => k.includes('/work-items')), ['GET /api/v1/work-items?mine=assigned&project=p', 'GET /api/v1/work-items?mine=assigned&project=q']);
});

test('recall: the Cell AIHub for a session, the station task face for a task', { timeout: 10_000 }, async () => {
  const hit = '{"items":[{"id":"mem_1","type":"fact.note","writer_kind":"session"}],"total":1}';
  const s = fakeCtx({ 'GET /api/v1/memories/search?excerpt=120&limit=20&project=p&q=needle': { body: hit } });
  assert.equal((await recall(s.ctx, { project: 'p', q: 'needle' }))?.toString(), hit);
  const w = fakeCtx({ 'GET /api/v1/memories/search?excerpt=120&limit=20&project=p&q=needle&writer_kind=session': { body: hit } });
  assert.equal((await recall(w.ctx, { project: 'p', q: 'needle', writerKind: 'session' }))?.toString(), hit);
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
  assert.equal(shown.meta?.toString(), meta.trimEnd());
  assert.equal(shown.body.toString(), 'a<b\n');
  assert.equal(shown.view.writer_kind, 'step');
  assert.equal(memoryJSONWithContent(shown.meta, shown.body).toString(), meta.trimEnd().slice(0, -1) + ',"content":"a<b\\n"}');
  const t = fakeCtx({}, { 'GET /task/memories/mem_1': { body: JSON.stringify({ meta: JSON.parse(meta), content: 'body' }) } }, 'tsk_1');
  const viaTask = await memoryShow(t.ctx, { id: 'mem_1' });
  assert.equal(viaTask.body.toString(), 'body');
  assert.equal(viaTask.view.id, 'mem_1');
});

test('memory comment writes the thread of a memory and is refused inside a task', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const first = { id: 'cmt_1', author: 'usr_1', author_name: '林', body: '还对吗？', created_at: '2026-12-29T10:20:00Z' };
  const reply = { ...first, id: 'cmt_2', ai_drafted: true, body: '对', reply_to: 'cmt_1' };
  const st = await fakeStation({ 'GET /profiles': noIndex,
    'POST /aihub/api/v1/memories/mem_1/thread': { status: 201, body: JSON.stringify(reply) },
    'GET /aihub/api/v1/memories/mem_1': { status: 200, body: JSON.stringify({ id: 'mem_1', type: 'fact.note', content_len: 4, thread: [first, reply] }) },
    'GET /aihub/api/v1/memories/mem_1?format=content': { status: 200, body: 'body' } });
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  try {
    assert.deepEqual(await runPf(['memory', 'comment', 'mem_1', '--body', '-', '--reply-to', 'cmt_1'], env, { stdin: '对' }), { code: 0, stderr: '',
      stdout: '\ncomment cmt_2\n  author:   林 (AI-drafted)\n  created:  2026-12-29T10:20:00Z\n  reply-to: cmt_1\n  body:\n    对\n' });
    assert.equal(st.seen.at(-1)!.body, '{"body":"对","reply_to":"cmt_1","ai_drafted":true}');
    assert.equal((await runPf(['--json', 'memory', 'comment', 'mem_1', '--body', '对'], env)).stdout, `${JSON.stringify(reply)}\n`);

    const tail = '\ncomments: 2\n  cmt_1  2026-12-29T10:20:00Z  林\n    还对吗？\n  cmt_2  2026-12-29T10:20:00Z  林 (AI-drafted)  reply-to cmt_1\n    对\n';
    assert.ok((await runPf(['memory', 'show', 'mem_1'], env)).stdout.endsWith(`content_len: 4\n\nbody\n${tail}`));
    assert.ok((await runPf(['memory', 'show', 'mem_1', '--max-bytes', '2'], env)).stdout
      .endsWith(`bo\n[truncated: showed 2 of 4 bytes — use --max-bytes 0 for the full body]\n${tail}`));

    st.seen.length = 0;
    const inTask = await runPf(['memory', 'comment', 'mem_1', '--body', '对'], { ...env, PF_DAEMON_ID: 's', PF_TASK_ID: 'tsk_1' });
    assert.equal(inTask.code, 1);
    assert.match(inTask.stderr, /pf memory comment refused inside a task agent/);
    for (const args of [['mem_1'], ['--body', 'x'], ['mem_1', 'mem_2', '--body', 'x']]) assert.equal((await runPf(['memory', 'comment', ...args], env)).code, 1);
    assert.deepEqual(st.seen, []);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('remember passes literal --help after -- as memory content instead of printing help', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const ws = { workspace: sc.ws };
  await sc.file.update(ws, { name: 'ws', project: { p: { hub: 'default' } } }, sc.file.read(ws));
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'POST /aihub/api/v1/memories': { status: 201, body: JSON.stringify({ id: 'mem_1', type: 'fact.note', visibility: 'project' }) },
  });
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  try {
    const res = await runPf(['remember', '--project', 'p', '--type', 'fact.note', '--', '--help'], env);
    assert.equal(res.code, 0);
    assert.equal(res.stderr, '');
    assert.ok(!/usage:/i.test(res.stdout));
    assert.match(res.stdout, /stored mem_1/);
    const post = st.seen.find((r) => r.method === 'POST' && r.path === '/aihub/api/v1/memories');
    assert.ok(post, 'expected POST /aihub/api/v1/memories');
    const body = JSON.parse(post.body) as { content?: string; project?: string; type?: string };
    assert.equal(body.content, '--help');
    assert.equal(body.project, 'p');
    assert.equal(body.type, 'fact.note');
  } finally {
    await st.close();
    sc.cleanup();
  }
});

function planOf(ws: Record<string, string[]>): Plan {
  return Plan.build(Object.entries(ws).map(([workspace, projects]) => ({ workspace, projects })));
}
