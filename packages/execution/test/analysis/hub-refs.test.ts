import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDecision, approvedByPerson, readPrepTicket } from '../../src/analysis/prep.ts';
import { acceptAnalysis } from '@polyforge/workitem';
import { T, World } from './fixtures.ts';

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
