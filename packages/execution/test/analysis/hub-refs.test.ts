import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDecision, approvedByPerson, readPrepTicket } from '../../src/analysis/prep.ts';
import { acceptAnalysis } from '@polyforge/workitem';
import { writePlanReviewSection } from '../../src/analysis/analysis_write.ts';
import { T, World, waitFor } from './fixtures.ts';

const ref = 'proj#42';
const path = '/api/v1/work-items/proj%2342';

test('prep reads a pre-escaped slug once, including raw waiting entries and approval events', T, async t => {
  const w = await new World().start();
  t.after(() => w.dispose());
  const waitingFor = [{ slug: 'proj#1', status: 'canceled' }];
  w.hub.ticket(ref, '', { source: 'ai', waitingFor, events: [{ type: 'status_changed', payload: { from: 'needs_owner', approved: true } }] });
  const row = await readPrepTicket(w.face, 'proj%2342');
  assert.equal(row.source, 'ai');
  assert.deepEqual(row.waiting_for, waitingFor);
  assert.equal(await approvedByPerson(w.face, 'proj%2342'), true);
  assert.deepEqual(w.hub.calls.map(c => c.path), [path, path + '?include=events']);
});

test('acceptance sends the whole slug to the dependency route, and the decision to the transition and comment routes', T, async t => {
  const w = await new World().start();
  t.after(() => w.dispose());
  w.hub.ticket(ref, '', { status: 'draft' });
  await acceptAnalysis(w.hub.client, { id: 'proj%2342', slug: ref, project: 'proj', content: '## 分析\n\n### 4. 与其他未完成票的依赖或冲突\n\n依赖：after #3\n' }, '2026-12-07', 'owner');
  assert.deepEqual(w.hub.deps, [{ blocking: 'proj#3', blocked: ref, kind: 'blocks' }]);
  const result = await applyDecision(w.face, ref, async () => ({ kind: 'needs_owner', asks: ['check <this>'] }));
  assert.equal(result.kind, 'needs_owner');
  assert.match(w.hub.commentsOf(ref)[0]!, /check <this>/);
  assert.deepEqual(w.hub.calls.map(c => c.method + ' ' + c.path), [
    'POST ' + path + '/dependencies', 'GET ' + path, 'PATCH ' + path, 'POST ' + path + '/comments',
  ]);
});

test('analysis and plan review write to the fenced slug after a stale read', T, async t => {
  const w = await new World().start();
  t.after(() => w.dispose());
  const task = await w.analysisTask(ref);
  w.hub.staleOnce = ref;
  const draft = await w.probeWrite(task, '### 1. 改动范围\n\n- draft\n');
  assert.equal(draft.code, 200, draft.body);
  await writePlanReviewSection(w.face, task, 1, ref, 'review text');
  const writes = w.hub.calls.filter(c => c.method === 'PATCH');
  assert.deepEqual(writes.map(c => c.path), [path, path, path]);
  assert.ok(writes.every(c => JSON.parse(c.body).lease_fence));
  assert.match(w.hub.content(ref), /owner edited while the task ran/);
  assert.match(w.hub.content(ref), /review text/);
});

test('redo archives on the same slug it read', T, async t => {
  const w = await new World().start();
  t.after(() => w.dispose());
  await w.fill(2);
  w.hub.ticket(ref, '## 分析\n\n### 1. 改动范围\n\nold draft\n');
  const r = await w.req('POST', '/analysis/redo', JSON.stringify({ work_item_id: ref, project: 'proj' }));
  assert.equal(r.code, 200, r.body);
  assert.equal(r.json.state, 'queued');
  assert.equal(w.hub.calls.find(c => c.method === 'PATCH')?.path, path);
  assert.match(w.hub.content(ref), /## 历次分析/);
});

test('cancellation posts one comment on the full slug without requeuing', T, async t => {
  const w = await new World().start();
  t.after(() => w.dispose());
  const id = await w.analysisTask(ref);
  const r = await w.req('POST', '/task/cancel/' + id);
  assert.equal(r.code, 200, r.body);
  await waitFor('comment request', () => w.hub.calls.some(c => c.method === 'POST' && c.path.startsWith('/api/v1/work-items/')));
  assert.equal(w.hub.commentsOf(ref).length, 1);
  assert.match(w.hub.commentsOf(ref)[0]!, /取消/);
  assert.deepEqual(w.queueIDs(), []);
});
