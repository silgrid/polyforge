// carries: packages/memory/src/memory.ts apps/workstation/service/data-scope.ts apps/workstation/service/test/station-fake.ts
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { createMemoryReader, createMemoryRoute } from '../src/memory.ts';
import { serveRoute, stubScope, unregistered } from '../../../apps/workstation/service/test/data-routes.ts';
import { offlinePf, pfConcurrency } from '../../../apps/workstation/service/station-pf.ts';
import { fakeStation, ok, refuse } from '../../../apps/workstation/service/test/station-fake.ts';
import type { FakeReply, FakeRequest } from '../../../apps/workstation/service/test/station-fake.ts';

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

/**
 * What the fake AIHub answers one read with (`recall` the memory search, `projects` a project, `memory` one memory as
 * pf shows it: its metadata and its body): JSON, a refusal (`exit`), a body that is no JSON or no UTF-8, no answer
 * (`timeout`), or JSON once a release file appears (`wait`).
 */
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
  // pf shows a memory as its metadata with the body as `content`: the metadata read, then the body read
  station.hub('GET', '/api/v1/memories/{id}', answer('memory', (body, req) => {
    const { content, ...meta } = body as Record<string, unknown>;
    if (req.query.get('format') !== 'content') return ok(meta);
    return typeof content === 'string' ? { text: content } : refuse('MEM-404', 'fixture: no body');
  }));
  // registered after the memory row: the search path matches the {id} pattern too, and the latest registration wins
  station.hub('GET', '/api/v1/memories/search', answer('recall', body => ok(body)));
  station.hub('GET', '/api/v1/projects/{p}', answer('projects', body => ok(body)));
  const scope = { profile: 'cell-1', project: 'polyforge', cwd };
  return {
    root, scope, station, reader: createMemoryReader(station.pf),
    replies: async (next: Record<string, Reply>) => { replies = next; },
    /** The AIHub reads made: `<profile> <path>?<query>`. */
    calls: async () => station.seen.map(line => line.replace(/^([^|]*)\|GET \/aihub/, '$1 ')),
  };
}

/** A memory search of cell-1 (or `profile`): its query as AIHub gets it. */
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
  await replies({ recall: json({ items: [null, { id: '--fake' }, row], total: 31, next_cursor: 'opaque_cursor' }) });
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

test('row limits, empty result and unsafe upstream cursor are handled at the projection boundary', async t => {
  const { scope, reader, replies } = await fixture(t);
  await replies({ recall: json({ items: Array.from({ length: 201 }, (_, i) => ({ id: `mem_${i}` })), next_cursor: '-bad' }) });
  for (const [input, limit] of [[{}, 20], [{ q: 'memory' }, 200]] as const) {
    const page = await reader.list(scope, input);
    assert.ok(page.ok);
    assert.equal(page.value.items.length, limit);
    assert.equal(page.value.items.at(-1)?.id, `mem_${limit - 1}`);
    assert.equal(page.value.nextCursor, undefined);
  }
  await replies({ recall: json({ items: [], total: 0, next_cursor: '界'.repeat(342) }) });
  assert.deepEqual(await reader.list(scope), { ok: true, value: { items: [] } });
});

test('scope, query, cursor and ID validation refuse before any pf invocation', async t => {
  const { scope, reader, calls } = await fixture(t);
  for (const badScope of [
    { ...scope, profile: '' }, { ...scope, profile: '--host' }, { ...scope, profile: 'cell-1\n' },
    { ...scope, project: 'bad/project' }, { ...scope, project: '--profile' },
    { ...scope, cwd: '.' }, { ...scope, cwd: '/bad\0path' },
  ]) assert.deepEqual(await reader.list(badScope), invalid);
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

test('detail resolves the authorized project, checks both IDs and caps UTF-8 content', async t => {
  const { scope, reader, replies, calls } = await fixture(t);
  const text = `\n${'a'.repeat(262141)}`;
  await replies({
    projects: json({ id: row.project_id, name: scope.project, members: [{ user_id: 'fixture-secret' }] }),
    memory: json({ ...row, content: `${text}🧪end` }),
  });
  assert.deepEqual(await reader.show(scope, row.id), { ok: true, value: { ...projectedRow, text } });
  assert.deepEqual(await calls(), ['cell-1 /api/v1/projects/polyforge', 'cell-1 /api/v1/memories/mem_first', 'cell-1 /api/v1/memories/mem_first?format=content']);
  for (const body of [
    { ...row, project_id: 'prj_other' }, { ...row, id: 'mem_other' },
    { ...row, project_id: undefined }, { ...row, content: undefined }, { memory: row },
  ]) {
    await replies({ projects: json({ id: row.project_id, name: scope.project }), memory: json(body) });
    assert.deepEqual(await reader.show(scope, row.id), unavailable);
  }
});

test('detail does not read an ID when project lookup cannot establish the scope', async t => {
  const { scope, reader, replies, calls } = await fixture(t);
  for (const projects of [json({ id: row.project_id, name: 'other' }), json({ name: scope.project }), { kind: 'exit' } as const]) {
    await replies({ projects, memory: json(row) });
    assert.deepEqual(await reader.show(scope, row.id), unavailable);
  }
  assert.deepEqual(await calls(), Array.from({ length: 3 }, () => 'cell-1 /api/v1/projects/polyforge'));
});

test('refusals and answers of another shape return only unavailable', async t => {
  const { scope, reader, replies } = await fixture(t);
  for (const reply of [
    { kind: 'exit' }, { kind: 'bad-json' }, { kind: 'bad-utf8' },
    json({ error: 'fixture-secret' }), json({ items: null }), json([]),
  ] as const) {
    await replies({ recall: reply });
    assert.deepEqual(await reader.list(scope), unavailable);
  }
  assert.deepEqual(await createMemoryReader(offlinePf()).list(scope), unavailable);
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
  const route = await serveRoute(t, createMemoryRoute(f.station.pf, scope));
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

test('a memory read that ends while its pf reads wait for a slot runs none of them later (B9)', async t => {
  const f = await routeFixture(t);
  await f.replies({ recall: json({ items: [row] }), projects: json({ id: row.project_id, name: 'polyforge' }), memory: json(row) });
  // Every service-wide pf slot busy for about 1.5 s.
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
  // The slots are all free again: the next read is answered at once.
  assert.equal((await f.raw('/api/memory?profile=cell-1&project=polyforge')).status, 200);
});
