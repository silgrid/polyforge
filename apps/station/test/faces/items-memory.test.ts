// carries: packages/memory/src/memory.ts packages/workspace/src/data-scope.ts apps/station/test/station-fake.ts
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { createMemoryReader } from '@polyforge/memory/host';
import { memorySource } from '../../src/faces/items.ts';
import { serveItems } from './items-fixture.ts';
import { stubScope, unregistered } from '../data-routes.ts';
import { pfConcurrency } from '@polyforge/contract/host';
import { offlinePf } from '../../src/assemble.ts';
import { fakeStation, ok, refuse, type FakeReply, type FakeRequest } from '../station-fake.ts';

const invalid = { ok: false, reason: 'invalid' };
const unavailable = { ok: false, reason: 'unavailable' };
const row = {
  id: 'mem_first', project_id: 'prj_alpha123', title: ' Read-only memory ', type: 'doc.design',
  updated_at: '2026-11-29T15:00:00Z', owner_user_id: 'fixture-secret', owner_display_name: 'Fixture Owner',
  content_sha: 'fixture-secret', content_excerpt: 'fixture-secret', writer_details: { model: 'fixture-secret' },
  content: 'fixture-secret',
};
const projectedRow = {
  id: 'mem_first', title: 'Read-only memory', project: 'polyforge', type: 'doc.design', updatedAt: row.updated_at,
};

type Reply = { kind: 'json'; body: unknown } | { kind: 'exit' | 'bad-json' | 'bad-utf8' | 'timeout' } | { kind: 'wait'; release: string; body: unknown };
const json = (body: unknown): Reply => ({ kind: 'json', body });

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-memory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = await mkdir(join(root, "project ' $cwd"), { recursive: true });
  assert.ok(cwd);
  const station = fakeStation({ root, cells: { default: {}, 'cell-1': {}, 'cell-2': {} } });
  let replies: Record<string, Reply> = {};
  const answer = (verb: string, shape: (body: unknown, req: FakeRequest) => FakeReply) => async (req: FakeRequest): Promise<FakeReply> => {
    const reply = replies[`${req.profile}:${verb}`] ?? replies[verb];
    switch (reply?.kind) {
      case 'json': return shape(reply.body, req);
      case 'exit': return refuse('CORE-500', 'fixture-secret upstream log');
      case 'bad-json': return { text: '{ fixture-secret' };
      case 'bad-utf8': return { status: 200, headers: { 'content-type': 'application/json' },
        body: Buffer.concat([Buffer.from('{"items":[],"hidden":"'), Buffer.from([0xff]), Buffer.from('"}')]) };
      case 'timeout': return new Promise(() => {});
      case 'wait':
        while (!existsSync(join(root, reply.release))) await delay(10);
        return shape(reply.body, req);
      default: return refuse('CORE-404', `fixture: no ${verb} reply`);
    }
  };
  station.hub('GET', '/api/v1/memories/{id}', answer('memory', (body, req) => {
    const { content, ...meta } = body as Record<string, unknown>;
    if (req.query.get('format') !== 'content') return ok(meta);
    return typeof content === 'string' ? { text: content } : refuse('MEM-404', 'fixture: no body');
  }));
  station.hub('POST', '/api/v1/memories/{id}/thread', answer('comment', body => ok(body, 201)));
  station.hub('GET', '/api/v1/memories/search', answer('recall', body => ok(body)));
  station.hub('GET', '/api/v1/projects/{p}', answer('projects', body => ok(body)));
  const scope = { profile: 'cell-1', project: 'polyforge', cwd };
  return {
    root, scope, station, reader: createMemoryReader(memorySource(station.pf)),
    replies: async (next: Record<string, Reply>) => { replies = next; },
    calls: async () => station.seen.map(line => line.replace(/^([^|]*)\|GET \/aihub/, '$1 ')),
  };
}

function recallOf(query: string, profile = 'cell-1') {
  return `${profile} /api/v1/memories/search?${query}`;
}

function setEnv(t: TestContext, keys: string[]) {
  for (const key of keys) {
    const previous = process.env[key];
    process.env[key] = 'fixture-secret';
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test('browse and continue with fixed argv in the authorized scope and project only UI fields', async t => {
  setEnv(t, ['PF_PROFILE', 'PF_TASK_ID', 'PF_WI_ID', 'PF_STATION_PASSWORD', 'PF_API_KEY', 'NODE_OPTIONS']);
  const { scope, reader, replies, calls } = await fixture(t);
  await replies({ recall: json({ items: [row], total: 31, next_cursor: 'opaque_cursor' }) });
  const page = { ok: true, value: { items: [projectedRow], nextCursor: 'opaque_cursor' } };
  assert.deepEqual(await reader.list(scope), page);
  assert.deepEqual(await reader.list(scope, { after: 'opaque_cursor' }), page);
  assert.deepEqual(await calls(), [
    recallOf('excerpt=120&limit=20&project=polyforge&sort=updated'),
    recallOf('after=opaque_cursor&excerpt=120&limit=20&project=polyforge&sort=updated'),
  ]);
});

test('search sends one literal query argument and preserves recall order without a browse cursor', async t => {
  const { scope, reader, replies, calls } = await fixture(t);
  const query = `记忆 "quote" $(literal) --project other`;
  await replies({ recall: json({ items: [row, { ...row, id: 'mem_second' }], next_cursor: 'opaque_cursor' }) });
  assert.deepEqual(await reader.list(scope, { q: ` ${query} ` }), {
    ok: true, value: { items: [projectedRow, { ...projectedRow, id: 'mem_second' }] },
  });
  assert.deepEqual(await calls(), [recallOf(`excerpt=120&limit=200&project=polyforge&q=${new URLSearchParams({ q: query }).toString().slice(2)}`)]);
});

test('query, cursor and ID validation refuse before any pf invocation', async t => {
  const { scope, reader, calls } = await fixture(t);
  for (const input of [
    { q: '' }, { q: '  ' }, { q: '\u0085' }, { q: ' --type' }, { q: 'hi\nworld' }, { q: 'x'.repeat(1025) },
    { q: '界'.repeat(342) }, { q: 'search', after: 'opaque' }, { q: 123 },
    { after: '-cursor' }, { after: 'x\0' }, { after: 'x'.repeat(1025) },
  ]) assert.deepEqual(await reader.list(scope, input), invalid);
  for (const id of ['--version', 'mem_', 'mem_a/b', 'mem_a\n', `mem_${'x'.repeat(125)}`, null]) {
    assert.deepEqual(await reader.show(scope, id), invalid);
  }
  assert.deepEqual(await calls(), []);
});

test('detail resolves the authorized project, checks the project of the memory and caps UTF-8 content', async t => {
  const { scope, reader, replies, calls } = await fixture(t);
  const text = `\n${'a'.repeat(262141)}`;
  await replies({
    projects: json({ id: row.project_id, name: scope.project, members: [{ user_id: 'fixture-secret' }] }),
    memory: json({ ...row, content: `${text}🧪end` }),
  });
  assert.deepEqual(await reader.show(scope, row.id), { ok: true, value: { ...projectedRow, text } });
  assert.deepEqual(await calls(), ['cell-1 /api/v1/projects/polyforge', 'cell-1 /api/v1/memories/mem_first', 'cell-1 /api/v1/memories/mem_first?format=content']);
  for (const body of [{ ...row, project_id: 'prj_other' }, { ...row, content: undefined }]) {
    await replies({ projects: json({ id: row.project_id, name: scope.project }), memory: json(body) });
    assert.deepEqual(await reader.show(scope, row.id), unavailable);
  }
});

test('detail does not read an ID when project lookup cannot establish the scope', async t => {
  const { scope, reader, replies, calls } = await fixture(t);
  for (const projects of [{ kind: 'bad-json' }, { kind: 'exit' }] as const) {
    await replies({ projects, memory: json(row) });
    assert.deepEqual(await reader.show(scope, row.id), unavailable);
  }
  assert.deepEqual(await calls(), Array.from({ length: 2 }, () => 'cell-1 /api/v1/projects/polyforge'));
});

test('refusals and answers that are not JSON return only unavailable', async t => {
  const { scope, reader, replies } = await fixture(t);
  for (const reply of [{ kind: 'exit' }, { kind: 'bad-json' }, { kind: 'bad-utf8' }] as const) {
    await replies({ recall: reply });
    assert.deepEqual(await reader.list(scope), unavailable);
  }
  assert.deepEqual(await createMemoryReader(memorySource(offlinePf())).list(scope), unavailable);
});

test('an AIHub that never answers ends at the reader\'s time limit', { timeout: 10000 }, async t => {
  const { scope, reader, replies, calls } = await fixture(t);
  await replies({ recall: { kind: 'timeout' } });
  assert.deepEqual(await reader.list(scope), unavailable);
  assert.equal((await calls()).length, 1);
});

async function routeFixture(t: TestContext, readable = true) {
  const f = await fixture(t);
  const a = await mkdir(join(f.root, 'ws-a'), { recursive: true }) ?? join(f.root, 'ws-a');
  const b = await mkdir(join(f.root, 'ws-b'), { recursive: true }) ?? join(f.root, 'ws-b');
  const pairs = [
    { workspace: a, profile: 'cell-1', project: 'polyforge' },
    { workspace: a, profile: 'cell-2', project: 'web' },
    { workspace: b, profile: 'cell-2', project: 'docs' },
  ];
  const { scope, state } = stubScope(readable ? pairs : undefined, [a, b]);
  const route = await serveItems(t, f.station.pf, f.root, scope);
  return { ...f, ...route, a, b, pairs, state };
}

test('the route reads one scoped Pair with its own --profile in that workspace and returns the scope', async t => {
  const f = await routeFixture(t);
  await f.replies({ 'cell-2:recall': json({ items: [{ ...row, id: 'mem_docs' }], next_cursor: 'next' }), recall: json({ items: [row] }) });
  const docs = await f.raw(`/api/memory?profile=cell-2&project=docs&workspace=${encodeURIComponent(f.b)}`);
  assert.equal(docs.status, 200);
  assert.deepEqual(docs.body, { pair: f.pairs[2], pairs: [f.pairs[2]], nextCursor: 'next',
    items: [{ ...projectedRow, id: 'mem_docs', project: 'docs' }] });
  const global = await f.raw('/api/memory?profile=cell-1&project=polyforge&q=design');
  assert.deepEqual(global.body, { pair: f.pairs[0], pairs: f.pairs, items: [projectedRow] });
  await f.replies({ projects: json({ id: row.project_id, name: 'web' }), memory: json(row) });
  const detail = await f.raw(`/api/memory/mem_first?profile=cell-2&project=web&workspace=${encodeURIComponent(f.a)}`);
  assert.deepEqual(detail.body, { memory: { ...projectedRow, project: 'web', text: row.content } });
  assert.deepEqual(await f.calls(), [
    recallOf('excerpt=120&limit=20&project=docs&sort=updated', 'cell-2'), recallOf('excerpt=120&limit=200&project=polyforge&q=design'),
    'cell-2 /api/v1/projects/web', 'cell-2 /api/v1/memories/mem_first', 'cell-2 /api/v1/memories/mem_first?format=content',
  ]);
  assert.deepEqual(f.state.asked, [f.b, undefined, f.a]);
});

test('a Pair outside the scope is 403, an unregistered workspace 404, malformed queries 400, all before pf', async t => {
  const f = await routeFixture(t);
  const inB = `workspace=${encodeURIComponent(f.b)}`;
  for (const path of [`/api/memory?profile=cell-1&project=polyforge&${inB}`, '/api/memory?profile=cell-1&project=docs',
    `/api/memory/mem_first?profile=cell-2&project=web&${inB}`, '/api/memory?profile=cell-3&project=docs']) {
    const res = await f.raw(path);
    assert.equal(res.status, 403, path);
    assert.equal(res.body.error, '该 AIHub · 项目不属于此工作空间。');
  }
  assert.deepEqual(await f.raw('/api/memory?profile=cell-1&project=polyforge&workspace=/elsewhere'), { status: 404, body: { error: unregistered } });
  for (const path of ['/api/memory', '/api/memory?project=polyforge', '/api/memory?profile=cell-1',
    '/api/memory?profile=cell-1&project=polyforge&workspace=relative', '/api/memory?profile=cell-1&project=polyforge&cwd=/tmp',
    '/api/memory?profile=cell-1&project=polyforge&profile=cell-1', '/api/memory/mem_first?profile=cell-1&project=polyforge&q=x',
    '/api/memory?profile=cell-1&project=polyforge&q=%0A']) {
    assert.equal((await f.raw(path)).status, 400, path);
  }
  assert.equal((await f.raw('/api/memory?profile=cell-1&project=polyforge', { method: 'POST', body: {} })).status, 405);
  assert.equal((await f.raw('/api/memory/notes')).status, 404);
  assert.deepEqual(await f.calls(), []);
});

test("a page's comment on a memory is read below its text and written in the authorized pair only", async t => {
  const f = await routeFixture(t);
  const at = { profile: 'cell-1', project: 'polyforge' };
  const send = (body: Record<string, unknown> = {}, id = 'mem_first') =>
    f.raw(`/api/memory/${id}/comments`, { method: 'POST', body: { ...at, body: '好的', ...body } });
  const first = { id: 'cmt_1', author: 'usr_lin', author_name: '林', body: '还对吗？', created_at: '2026-12-29T10:20:00Z' };
  const reads = { projects: json({ id: row.project_id, name: 'polyforge' }), memory: json({ ...row, thread: [first] }) };
  await f.replies({ ...reads, comment: json({ ...first, id: 'cmt_2', body: '好的', reply_to: 'cmt_1' }) });
  const shown = { id: 'cmt_1', author: '林', body: '还对吗？', createdAt: first.created_at };
  assert.deepEqual((await f.raw('/api/memory/mem_first?profile=cell-1&project=polyforge')).body.memory.thread, [shown]);
  assert.deepEqual(await send({ replyTo: 'cmt_1' }), { status: 200, body: { ok: true, comment: { ...shown, id: 'cmt_2', body: '好的', replyTo: 'cmt_1' } } });
  const written = async () => f.station.seen.filter(line => line.includes('|POST'));
  assert.deepEqual(await written(), ['cell-1|POST /aihub/api/v1/memories/mem_first/thread {"body":"好的","reply_to":"cmt_1"}']);

  for (const [code, status, error, outcome] of [
    ['MEM-403', 403, '你在这个项目里只能看，不能评论。', 'refused'],
    ['MEM-404', 404, '这条记忆或要回复的评论找不到了，没有发出去。', 'refused'],
    ['CORE-500', 502, '没有收到回音，可能已经发出去了，先看看上面有没有。', 'unknown'],
  ] as const) {
    f.station.hub('POST', '/api/v1/memories/{id}/thread', refuse(code, 'fixture'));
    assert.deepEqual(await send(), { status, body: { error, code, ok: false, outcome } });
  }

  const sent = (await written()).length;
  for (const [body, status, id] of [[{ body: '' }, 400], [{ cwd: '/tmp' }, 400], [{}, 404, 'notes'], [{ project: 'docs' }, 403], [{ workspace: f.b }, 403]] as const) {
    const refused = await send(body, id);
    assert.deepEqual([refused.status, refused.body.outcome], [status, 'refused'], JSON.stringify(body));
  }
  await f.replies({ ...reads, projects: json({ id: 'prj_other', name: 'polyforge' }) });
  assert.deepEqual(await send(), { status: 404, body: { error: '无法读取此项目的记忆。', ok: false, outcome: 'refused' } });
  assert.equal((await written()).length, sent);
});

test('an unreadable scope degrades the list and refuses the detail without calling pf', async t => {
  const f = await routeFixture(t, false);
  assert.deepEqual((await f.raw('/api/memory?profile=cell-1&project=polyforge')).body,
    { pair: null, pairs: [], items: [], unavailable: '无法读取工作空间的 AIHub 配置。' });
  assert.equal((await f.raw('/api/memory/mem_first?profile=cell-1&project=polyforge')).status, 503);
  await f.replies({ recall: { kind: 'exit' } });
  assert.deepEqual(await f.calls(), []);
});

test('an unreadable recall is reported with the Pair, and a logout during the read is refused', async t => {
  const f = await routeFixture(t);
  await f.replies({ recall: { kind: 'exit' } });
  assert.deepEqual((await f.raw('/api/memory?profile=cell-1&project=polyforge')).body,
    { pair: f.pairs[0], pairs: f.pairs, items: [], unavailable: '无法读取项目记忆。' });
  await f.replies({ recall: { kind: 'wait', release: 'release-recall', body: { items: [row] } } });
  const pending = f.raw('/api/memory?profile=cell-1&project=polyforge');
  const deadline = Date.now() + 4000;
  while ((await f.calls()).length < 2 && Date.now() < deadline) await delay(15);
  f.logout();
  await writeFile(join(f.root, 'release-recall'), '');
  assert.equal((await pending).status, 401);
});

test('a memory read that ends while its pf reads wait for a slot runs none of them later', async t => {
  const f = await routeFixture(t);
  await f.replies({ recall: json({ items: [row] }), projects: json({ id: row.project_id, name: 'polyforge' }), memory: json(row) });
  const busy = Array.from({ length: pfConcurrency }, () => f.station.pf.local('hold', { cwd: f.a }, () => delay(1500)));
  for (const path of ['/api/memory?profile=cell-1&project=polyforge', '/api/memory/mem_first?profile=cell-1&project=polyforge']) {
    const client = new AbortController();
    const read = f.raw(path, { signal: client.signal });
    await delay(200);
    client.abort();
    await assert.rejects(read, { name: 'AbortError' });
  }
  await Promise.all(busy);
  await delay(300);
  assert.deepEqual(await f.calls(), []);
  assert.equal((await f.raw('/api/memory?profile=cell-1&project=polyforge')).status, 200);
});
