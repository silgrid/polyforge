import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { defaultMemoryPolicy } from '@polyforge/contract/host';
import { stepInjection } from '@polyforge/memory';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mem-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const read = (name: string) => JSON.parse(readFileSync(join(dir, 'runtime-state', `${name}.json`), 'utf8'));
  const item = { id: 'one', project_id: 'demo', goal: ' fix crash', labels: ['cli'], content: 'not part of query' };
  return { dir, item, read };
}

test('claim recall is scoped by project, excludes ticket content and writes only excerpt fields and effective policy', async t => {
  const { item, dir, read } = fixture(t);
  const hit = { id: 'm', type: 'fact', title: 'read me', excerpt: 'excerpt' };
  const policy = { record: [] as string[] };
  const prompt = await stepInjection({ dir, item, topK: 101, policy, async recall(...args) {
    policy.record.push('later edit');
    assert.deepEqual(args, ['fix crash cli', 'demo', 50]);
    return [{ ...hit, extra: 'not exposed' }];
  } });
  assert.match(prompt, /runtime-state\/recalled-memories.json/);
  assert.match(prompt, /runtime-state\/memory-policy.json/);
  const snapshot = read('recalled-memories');
  assert.equal(snapshot.work_item_id, 'one');
  assert.equal(snapshot.top_k, 50);
  assert.deepEqual(snapshot.items, [hit]);
  assert.deepEqual(read('memory-policy'), { record: [], skip: defaultMemoryPolicy().skip });
});

test('an empty query, no matches or a failed search leaves a noticed empty snapshot without blocking claim', async t => {
  for (const reason of ['no task definition', 'no memories', 'memory search failed']) {
    const { dir, item, read } = fixture(t);
    if (reason === 'no task definition') { item.goal = ''; item.labels = []; }
    let calls = 0;
    await stepInjection({ dir, item, topK: -1, async recall() {
      calls++;
      if (reason === 'memory search failed') throw new Error('offline');
      return [];
    } });
    const snap = read('recalled-memories');
    assert.equal(calls, reason === 'no task definition' ? 0 : 1);
    assert.match(snap.notice, new RegExp(reason));
    assert.deepEqual(snap.items, []);
    assert.equal(snap.top_k, 10);
    assert.deepEqual(read('memory-policy'), defaultMemoryPolicy());
  }
});
