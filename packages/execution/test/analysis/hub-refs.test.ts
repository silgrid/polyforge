import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acceptAnalysis } from '@polyforge/workitem';
import { T, World } from './fixtures.ts';

const ref = 'proj#42';
const path = '/api/v1/work-items/proj%2342';

test('acceptance sends the whole slug to the dependency route', T, async t => {
  const w = await new World().start();
  t.after(() => w.dispose());
  w.hub.ticket(ref, '', { status: 'draft' });
  await acceptAnalysis(w.hub.client, { id: 'proj%2342', slug: ref, project: 'proj', content: '## 分析\n\n### 4. 与其他未完成票的依赖或冲突\n\n依赖：after #3\n' }, '2026-12-07', 'owner');
  assert.deepEqual(w.hub.deps, [{ blocking: 'proj#3', blocked: ref, kind: 'blocks' }]);
  assert.deepEqual(w.hub.calls.map(c => c.method + ' ' + c.path), ['POST ' + path + '/dependencies']);
});
