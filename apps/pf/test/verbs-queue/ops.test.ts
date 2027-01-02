import { stationCarrier as workCalls } from '@polyforge/execution';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AihubClient, type HubAnswer, type HubExchange } from '@polyforge/hub';
import { Plan } from '@polyforge/settings';
import type { EngineRequest, EngineResponse } from '@polyforge/contract/host';
import type { OpContext } from '@polyforge/execution';
import { queueItems } from '../../src/verbs/queue/index.ts';
import { decodeMemoryMeta, memoryJSONWithContent, readMemory, recall } from '@polyforge/memory';
import { fakeStation, noIndex, runPf, scratch, takeRequests, type TakenRequest } from '../helpers.ts';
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

const getProfiles: TakenRequest = { method: 'GET', path: '/profiles' };
const getStatus: TakenRequest = { method: 'GET', path: '/status' };
const get = (path: string): TakenRequest => ({ method: 'GET', path });

test('queue refuses invalid or mutually exclusive flag combinations before sending requests', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const st = await fakeStation({ 'GET /profiles': noIndex });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const cases: Array<[string[], string]> = [
    [['queue', '--readable', '--project', 'alpha'], 'pf: queue: --readable cannot be combined with --project (it reads every project the key may read)\n'],
    [['queue', '--readable', '--ready'], "pf: queue: --readable cannot be combined with --ready (the ready queue is one project's)\n"],
    [['queue', '--readable', '--mine', 'everyone'], 'pf: queue: --mine must be any, reported, assigned or ran (got "everyone")\n'],
    [['queue', '--ready', '--project', 'alpha', '--mine', 'any'], 'pf: queue: --mine cannot be combined with --ready (it filters the default list mode only)\n'],
    [['queue', '--project', 'polyforge', '--limit', '0'], 'pf: queue: --limit must be 1..200\n'],
    [['queue', '--project', 'polyforge', '--limit', '-3'], 'pf: queue: --limit must be 1..200\n'],
    [['queue', '--project', 'polyforge', '--limit', '201'], 'pf: queue: --limit must be 1..200\n'],
    [['queue', '--project', 'polyforge', '--ready', '--limit', '5'], 'pf: queue: --limit cannot be combined with --ready (it caps the default list mode only)\n'],
    [['queue', '--project', 'polyforge', '--ready', '--limit', '201'], 'pf: queue: --limit cannot be combined with --ready (it caps the default list mode only)\n'],
    [['queue', '--after', 'CUR1'], "pf: queue: --after needs --project (a cursor continues one project's list)\n"],
    [['queue', '--ready', '--project', 'alpha', '--after', 'CUR1'], 'pf: queue: --after cannot be combined with --ready (the ready queue does not page)\n'],
    [['queue', '--ready', '--summary', '--project', 'alpha'], 'pf: queue: --summary cannot be combined with --ready (it summarizes the default list mode only)\n'],
    [['queue', '--project', 'p', '--attr', 'foo'], 'pf: queue: --attr "foo" is not <path>=<value>\n'],
    [['queue', '--project', 'p', '--attr', '=v'], 'pf: queue: --attr "=v" is not <path>=<value>\n'],
    [['queue', '--project', 'p', '--ready', '--attr', 'a.b=c'], 'pf: queue: --bundle/--attr cannot be combined with --ready (they filter the default list mode only)\n'],
    [['queue', '--project', 'p', '--ready', '--bundle', 'lane_x'], 'pf: queue: --bundle/--attr cannot be combined with --ready (they filter the default list mode only)\n'],
  ];
  for (const [args, stderr] of cases) {
    assert.deepEqual(await runPf(args, env), { code: 1, stdout: '', stderr }, args.join(' '));
    assert.deepEqual(takeRequests(st), [], args.join(' '));
  }
});

test('cancel sends POST /jobs/<id>/cancel with empty body, prints status in human mode, passes JSON through, and requires one id', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const canceled = '{"id":"wi_abc","slug":"pf-42","project":"polyforge","goal":"g","status":"canceled","priority":"normal","created_at":"t"}';
  const st = await fakeStation({ 'GET /profiles': noIndex, 'POST /jobs/wi_abc/cancel': { status: 200, body: canceled } });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const cancelReqs: TakenRequest[] = [getProfiles, { method: 'POST', path: '/jobs/wi_abc/cancel' }];
  assert.deepEqual(await runPf(['cancel', 'wi_abc'], env), { code: 0, stdout: 'cancelled pf-42 (status canceled)\n', stderr: '' });
  assert.deepEqual(takeRequests(st), cancelReqs);
  assert.deepEqual(await runPf(['--json', 'cancel', 'wi_abc'], env), { code: 0, stdout: canceled + '\n', stderr: '' });
  assert.deepEqual(takeRequests(st), cancelReqs);
  assert.deepEqual(await runPf(['cancel'], env), { code: 1, stdout: '', stderr: 'pf: cancel: expected exactly one work item id\n' });
  assert.deepEqual(takeRequests(st), []);
});

test('queue merges all mapped workspaces in human, JSON, and summary modes and supports --after pagination', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  const wsA = sc.ws;
  const wsB = sc.ws + 'B';
  await sc.file.update({ workspace: wsA }, { name: 'wsA', project: { alpha: { hub: 'default' } } }, sc.file.read({ workspace: wsA }));
  await sc.file.update({ workspace: wsB }, { name: 'wsB', project: { beta: { hub: 'default' } } }, sc.file.read({ workspace: wsB }));
  const aItems = [{ id: 'wi_a', slug: 'a-1', seq: 1, project_id: 'prj_a', project: 'alpha', status: 'ready', priority: 'normal', goal: 'alpha goal', content: '## 验收\n- ok\n\n## 分析\n- note\n', labels: ['infra'], attrs: { team: 'x' }, reporter: 'usr_1', bundle_name: 'develop', created_at: 't', updated_at: 't' }];
  const bItems = [{ id: 'wi_b', slug: 'b-1', project: 'beta', status: 'ready', priority: 'high', goal: 'beta goal', created_at: 't' }];
  const sumItems = [
    { id: 'wi_ready', slug: 'alpha#3', seq: 3, project: 'alpha', goal: 'ready ticket', status: 'ready', priority: 'normal', parent_id: null, reporter: 'usr_1', assignee: null, bundle_name: 'develop', source: 'human', created_at: 't', updated_at: 't', closed_at: null, waiting_for: [{ slug: 'alpha#9', status: 'failed', via: 'child' }], content_facts: { acceptance: true, analysis: true }, child_count: 2 },
  ];
  const rawSummaryPage = '{"items":[{"id":"wi_ready","slug":"alpha#3","seq":3,"project":"alpha","goal":"ready ticket","status":"ready","priority":"normal","parent_id":null,"bundle_name":"develop","created_at":"t","updated_at":"t","closed_at":null,"waiting_for":[{"slug":"alpha#9","status":"failed","via":"child"}],"content_facts":{"acceptance":true,"analysis":true},"child_count":2}],"total":1,"extra_passthrough":  true}';
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/projects/alpha': { status: 200, body: '{"name":"alpha","status":"active"}' },
    'GET /aihub/api/v1/projects/beta': { status: 200, body: '{"name":"beta","status":"active"}' },
    'GET /aihub/api/v1/work-items?project=alpha': { status: 200, body: JSON.stringify({ items: aItems, total: 1 }) },
    'GET /aihub/api/v1/work-items?project=beta': { status: 200, body: JSON.stringify({ items: bItems, total: 1 }) },
    'GET /aihub/api/v1/work-items/summary?project=alpha': { status: 200, body: JSON.stringify({ items: sumItems, total: 1 }) },
    'GET /aihub/api/v1/work-items/summary?project=beta': { status: 200, body: '{"items":[],"total":0}' },
    'GET /aihub/api/v1/work-items/summary?limit=5&project=alpha&status=ready': { status: 200, body: rawSummaryPage },
    'GET /aihub/api/v1/work-items/summary?after=CUR1&limit=50&project=alpha': { status: 200, body: JSON.stringify({ items: sumItems, total: 1, next_cursor: 'CUR2' }) },
    'GET /aihub/api/v1/work-items?after=CUR1&project=alpha&status=ready': { status: 200, body: JSON.stringify({ items: aItems, total: 1, next_cursor: 'CUR2' }) },
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const merged = await runPf(['queue'], env);
  assert.deepEqual(merged, {
    code: 0,
    stdout: '2 work item(s)\nSLUG  PROJECT  STATUS  SESSION  PRIORITY  BUNDLE   GOAL\n----  -------  ------  -------  --------  -------  ----------\na-1   alpha    ready   -        normal    develop  alpha goal\nb-1   beta     ready   -        high      -        beta goal\n',
    stderr: '',
  });
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/projects/alpha'), get('/aihub/api/v1/work-items?project=alpha'), get('/aihub/api/v1/projects/beta'), get('/aihub/api/v1/work-items?project=beta'), getStatus, getStatus]);
  const mergedJson = await runPf(['--json', 'queue'], env);
  assert.equal(mergedJson.code, 0, mergedJson.stderr);
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/projects/alpha'), get('/aihub/api/v1/work-items?project=alpha'), get('/aihub/api/v1/projects/beta'), get('/aihub/api/v1/work-items?project=beta'), getStatus, getStatus]);
  const doc = JSON.parse(mergedJson.stdout) as { items: Array<Record<string, unknown>>; total: number };
  assert.equal(doc.total, 2);
  assert.deepEqual(doc.items[0], {
    id: 'wi_a', slug: 'a-1', seq: 1, project_id: 'prj_a', project: 'alpha', goal: 'alpha goal',
    content: '## 验收\n- ok\n\n## 分析\n- note\n', parent_id: null, status: 'ready', priority: 'normal',
    milestone: null, labels: ['infra'], attrs: { team: 'x' }, reporter: 'usr_1', assignee: null,
    waiting_on: null, bundle_name: 'develop', source: '', created_at: 't', updated_at: 't', closed_at: null, comments: null,
  });
  assert.deepEqual([doc.items[1]!.slug, doc.items[1]!.seq, doc.items[1]!.project_id], ['b-1', 0, '']);
  const sumMerged = await runPf(['--json', 'queue', '--summary'], env);
  assert.equal(sumMerged.code, 0, sumMerged.stderr);
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/projects/alpha'), get('/aihub/api/v1/work-items/summary?project=alpha'), get('/aihub/api/v1/projects/beta'), get('/aihub/api/v1/work-items/summary?project=beta'), getStatus, getStatus]);
  const sumDoc = JSON.parse(sumMerged.stdout) as { items: Array<Record<string, unknown>>; total: number };
  assert.equal(sumDoc.total, 1);
  assert.deepEqual(sumDoc.items[0], {
    id: 'wi_ready', slug: 'alpha#3', seq: 3, project: 'alpha', goal: 'ready ticket', status: 'ready',
    priority: 'normal', parent_id: null, reporter: 'usr_1', assignee: null, bundle_name: 'develop', source: 'human',
    created_at: 't', updated_at: 't', closed_at: null, waiting_for: [{ slug: 'alpha#9', status: 'failed', via: 'child' }],
    content_facts: { acceptance: true, analysis: true }, child_count: 2, child_failed: true,
  });
  for (const dropped of ['content', 'labels', 'attrs', 'comments']) {
    assert.equal(dropped in sumDoc.items[0]!, false, dropped);
  }
  const singleSum = await runPf(['--json', 'queue', '--project', 'alpha', '--summary', '--status', 'ready', '--limit', '5'], env);
  assert.deepEqual(singleSum, { code: 0, stdout: rawSummaryPage + '\n', stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/work-items/summary?limit=5&project=alpha&status=ready')]);
  const sumHuman = await runPf(['queue', '--project', 'alpha', '--summary'], env);
  assert.equal(sumHuman.code, 0, sumHuman.stderr);
  assert.ok(sumHuman.stdout.includes('ready (需要交互：子工单失败)'), sumHuman.stdout);
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/work-items/summary?project=alpha'), getStatus, getStatus]);
  const afterHuman = await runPf(['queue', '--project', 'alpha', '--status', 'ready', '--after', 'CUR1'], env);
  assert.equal(afterHuman.code, 0, afterHuman.stderr);
  assert.ok(afterHuman.stdout.endsWith('\nmore work items: --after CUR2\n'), afterHuman.stdout);
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/work-items?after=CUR1&project=alpha&status=ready'), getStatus, getStatus]);
  const afterJson = await runPf(['--json', 'queue', '--project', 'alpha', '--summary', '--limit', '50', '--after', 'CUR1'], env);
  assert.equal(afterJson.code, 0, afterJson.stderr);
  assert.equal(JSON.parse(afterJson.stdout).next_cursor, 'CUR2');
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/work-items/summary?after=CUR1&limit=50&project=alpha')]);
});

test('queue renders SESSION column across list and --ready, passes --limit, --bundle, and --attr filters, and lists explicit deactivated projects', { timeout: 20_000 }, async (t) => {
  const sc = await scratch();
  t.after(() => sc.cleanup());
  await sc.file.update({ workspace: sc.ws }, { name: 'ws', project: { live: { hub: 'default' }, extra: { hub: 'default' }, frozen: { hub: 'default' } } }, sc.file.read({ workspace: sc.ws }));
  const twoRows = '{"items":[{"id":"wi_1","slug":"pf-1","status":"running","priority":"high","project":"polyforge","goal":"fix the thing","created_at":"t0","session_fingerprint":"ab12cd34ef56aa00"},{"id":"wi_2","slug":"pf-2","status":"ready","priority":"normal","project":"polyforge","goal":"another goal","created_at":"t0"}],"total":2}';
  const readyBody = '{"items":[{"id":"wi_1","slug":"pf-1","status":"running","priority":"high","project":"polyforge","goal":"fix the thing","created_at":"t0","session_fingerprint":"ab12cd34ef56aa00"},{"id":"wi_2","slug":"pf-2","status":"ready","priority":"normal","project":"polyforge","goal":"another goal","created_at":"t0"}],"running":[],"paused":[]}';
  const liveBody = '{"items":[{"id":"wi_l","slug":"live#1","project":"live","status":"ready","priority":"normal","goal":"row of live","created_at":"t"}],"total":1}';
  const extraBody = '{"items":[{"id":"wi_e","slug":"extra#1","project":"extra","status":"ready","priority":"normal","goal":"row of extra","created_at":"t"}],"total":1}';
  const frozenBody = '{"items":[{"id":"wi_f","slug":"frozen#1","project":"frozen","status":"ready","priority":"normal","goal":"row of frozen","created_at":"t"}],"total":1}';
  const filterPaths = [
    '/aihub/api/v1/work-items?limit=1&project=polyforge',
    '/aihub/api/v1/work-items?limit=2&project=polyforge',
    '/aihub/api/v1/work-items?limit=200&project=polyforge&status=ready',
    '/aihub/api/v1/work-items?bundle=bundle9&project=proj_q',
    '/aihub/api/v1/work-items?attr=x.y%3Az&bundle=b-2&limit=7&project=proj_q&status=done',
    '/aihub/api/v1/work-items?attr=q7.k2%3Av%3Aw%3Dx&attr=a.b%3Ac&bundle=lane_x&project=p',
    '/aihub/api/v1/work-items?attr=m.n%3A&project=p',
    '/aihub/api/v1/work-items?attr=r_s.t-u%3Ahello+world&attr=k%3A%E5%80%BC&project=p',
  ];
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/projects/live': { status: 200, body: '{"name":"live","status":"active"}' },
    'GET /aihub/api/v1/projects/extra': { status: 200, body: '{"name":"extra","status":"active"}' },
    'GET /aihub/api/v1/projects/frozen': { status: 200, body: '{"name":"frozen","status":"deactivated"}' },
    'GET /aihub/api/v1/projects/polyforge/ready-queue': { status: 200, body: readyBody },
    'GET /aihub/api/v1/work-items?project=live': { status: 200, body: liveBody },
    'GET /aihub/api/v1/work-items?project=extra': { status: 200, body: extraBody },
    'GET /aihub/api/v1/work-items?project=frozen': { status: 200, body: frozenBody },
    'GET /aihub/api/v1/work-items?attr=a.b%3Ac&bundle=lane_x&project=live': { status: 200, body: liveBody },
    'GET /aihub/api/v1/work-items?attr=a.b%3Ac&bundle=lane_x&project=extra': { status: 200, body: extraBody },
    ...Object.fromEntries(filterPaths.map((p) => [`GET ${p}`, { status: 200, body: twoRows }])),
  });
  t.after(() => st.close());
  const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
  const table = '2 work item(s)\nSLUG  PROJECT    STATUS   SESSION           PRIORITY  BUNDLE  GOAL\n----  ---------  -------  ----------------  --------  ------  -------------\npf-1  polyforge  running  ab12cd34ef56aa00  high      -       fix the thing\npf-2  polyforge  ready    -                 normal    -       another goal\n';
  assert.deepEqual(await runPf(['queue', '--project', 'polyforge', '--limit', '2'], env), { code: 0, stdout: table, stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/work-items?limit=2&project=polyforge'), getStatus, getStatus]);
  assert.deepEqual(await runPf(['--json', 'queue', '--project', 'polyforge', '--limit', '2'], env), { code: 0, stdout: twoRows + '\n', stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/work-items?limit=2&project=polyforge')]);
  assert.deepEqual(await runPf(['queue', '--project', 'polyforge', '--ready'], env), { code: 0, stdout: table, stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/projects/polyforge/ready-queue'), getStatus, getStatus]);
  assert.deepEqual(await runPf(['--json', 'queue', '--project', 'polyforge', '--ready'], env), { code: 0, stdout: readyBody + '\n', stderr: '' });
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/projects/polyforge/ready-queue')]);
  for (const [args, expectPath] of [
    [['--json', 'queue', '--project', 'polyforge', '--limit', '1'], '/aihub/api/v1/work-items?limit=1&project=polyforge'],
    [['--json', 'queue', '--project', 'polyforge', '--status', 'ready', '--limit', '200'], '/aihub/api/v1/work-items?limit=200&project=polyforge&status=ready'],
    [['--json', 'queue', '--project', 'proj_q', '--bundle', 'bundle9'], '/aihub/api/v1/work-items?bundle=bundle9&project=proj_q'],
    [['--json', 'queue', '--project', 'proj_q', '--status', 'done', '--limit', '7', '--bundle', 'b-2', '--attr', 'x.y=z'], '/aihub/api/v1/work-items?attr=x.y%3Az&bundle=b-2&limit=7&project=proj_q&status=done'],
    [['--json', 'queue', '--project', 'p', '--attr', 'q7.k2=v:w=x', '--attr', 'a.b=c', '--bundle', 'lane_x'], '/aihub/api/v1/work-items?attr=q7.k2%3Av%3Aw%3Dx&attr=a.b%3Ac&bundle=lane_x&project=p'],
    [['--json', 'queue', '--project', 'p', '--attr', 'm.n='], '/aihub/api/v1/work-items?attr=m.n%3A&project=p'],
    [['--json', 'queue', '--project', 'p', '--attr', 'r_s.t-u=hello world', '--attr', 'k=值'], '/aihub/api/v1/work-items?attr=r_s.t-u%3Ahello+world&attr=k%3A%E5%80%BC&project=p'],
  ] as Array<[string[], string]>) {
    assert.deepEqual(await runPf(args, env), { code: 0, stdout: twoRows + '\n', stderr: '' }, args.join(' '));
    assert.deepEqual(takeRequests(st), [getProfiles, get(expectPath)], args.join(' '));
  }
  const merged = await runPf(['queue'], env);
  assert.equal(merged.code, 0, merged.stderr);
  assert.ok(merged.stdout.includes('live#1') && merged.stdout.includes('extra#1') && !merged.stdout.includes('frozen#1'), merged.stdout);
  assert.deepEqual(takeRequests(st), [
    getProfiles, get('/aihub/api/v1/projects/live'), get('/aihub/api/v1/work-items?project=live'),
    get('/aihub/api/v1/projects/extra'), get('/aihub/api/v1/work-items?project=extra'), get('/aihub/api/v1/projects/frozen'),
    getStatus, getStatus,
  ]);
  const explicitFrozen = await runPf(['queue', '--project', 'frozen'], env);
  assert.equal(explicitFrozen.code, 0, explicitFrozen.stderr);
  assert.ok(explicitFrozen.stdout.includes('frozen#1'), explicitFrozen.stdout);
  assert.deepEqual(takeRequests(st), [getProfiles, get('/aihub/api/v1/work-items?project=frozen'), getStatus, getStatus]);
  const mergedFilter = await runPf(['--json', 'queue', '--attr', 'a.b=c', '--bundle', 'lane_x'], env);
  assert.equal(mergedFilter.code, 0, mergedFilter.stderr);
  assert.deepEqual(takeRequests(st), [
    getProfiles, get('/aihub/api/v1/projects/live'), get('/aihub/api/v1/work-items?attr=a.b%3Ac&bundle=lane_x&project=live'),
    get('/aihub/api/v1/projects/extra'), get('/aihub/api/v1/work-items?attr=a.b%3Ac&bundle=lane_x&project=extra'), get('/aihub/api/v1/projects/frozen'),
    getStatus, getStatus,
  ]);
});
