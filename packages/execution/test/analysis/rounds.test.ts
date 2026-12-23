// rounds.test.ts — one analysis round per ticket across machines, over the fake AIHub's `analysis` lease.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asPfError } from '@polyforge/kernel';
import { Hub, T, World, waitFor } from './fixtures.ts';
const body = '## 背景\n\nthe ticket body\n\n## 验收\n\n- AC1 it works\n\n## 分析\n\n### 1. 改动范围\n\n- src/a.ts\n\n估算：app 新增 1 个文件、修改 2 个文件、单元 2 个\n组件：1 个（core）\n底层：否（x）\n涉及路径：app:src/a.ts\n\n### 2. 验收\n\n- AC1 运行 (proof: `go test ./x`, run in app; expect: PASS) [能失败]\n\n### 3. 断言旧行为的已有测试与文档\n\n无\n\n### 4. 与其他未完成票的依赖或冲突\n\n无\n\n### 5. 相关记忆\n\n无\n\n### 6. 风险\n\n无\n\n### 7. 已定（原型验证）\n\n无\n\n### 8. 问人清单\n\n无\n\n### 9. 建议车道\n\n建议车道：develop\n\n改的是代码\n\n### 何时必须交回\n\n无\n';
async function twoStations(): Promise<[Hub, World, World]> {
  const hub = new Hub();
  hub.clockMs = Date.parse('2026-12-07T09:00:00Z');
  const a = await new World({ hub, machine: 'm_a' }).start();
  const b = await new World({ hub, machine: 'm_b' }).start();
  return [hub, a, b];
}
test('two stations decide one hand-written ticket at once: a held round refuses the other naming its machine', T, async () => {
  const [hub, a, b] = await twoStations();
  try {
    const wi = 'wi_race';
    hub.ticket(wi, body, { status: 'draft' });
    await a.face.rounds.register(wi, 'ana_0000000000000001');
    const lost = await b.enqueue(wi);
    assert.equal(lost.state, 'failed', JSON.stringify(lost));
    assert.ok(lost.detail!.includes('held by machine m_a'), lost.detail);
    assert.equal(hub.tickets.get(wi)!.status, 'draft', 'the refused decision leaves the ticket in draft');
    await a.face.rounds.release(wi);
    const won = await a.enqueue(wi);
    assert.equal(won.state, 'decided', JSON.stringify(won));
    assert.equal(hub.tickets.get(wi)!.status, 'needs_owner');
    assert.equal(hub.roundOf(wi), undefined, 'the round is released after the decision');
    assert.equal(hub.calls.filter((c) => c.method === 'PATCH' && c.path === '/api/v1/work-items/' + wi).length, 1);
  } finally {
    await a.dispose();
    await b.dispose();
  }
});
test('an AIHub that predates analysis rounds refuses the decision and leaves the ticket and tasks alone', T, async () => {
  const hub = new Hub();
  hub.refuseRounds = 'LEASE_SESSION_NOT_HELD';
  const w = await new World({ hub }).start();
  try {
    hub.ticket('wi_old', body, { status: 'draft' });
    const before = hub.content('wi_old');
    const r = await w.enqueue('wi_old');
    assert.equal(r.state, 'failed');
    assert.ok(r.detail!.includes('upgrade the AIHub first'), r.detail);
    assert.equal(hub.content('wi_old'), before);
    assert.equal((await w.tasks.list()).length, 0);
  } finally {
    await w.dispose();
  }
});
test('stopping refuses task admission and closing refuses enqueue and redo', T, async () => {
  const w = await new World().start();
  try {
    w.shuttingDown = true;
    assert.throws(() => w.face.taskHooks().admit(), (e: unknown) => asPfError(e)?.code === 'DAEMON-410');
    await w.face.close();
    assert.deepEqual(await w.enqueue('wi_x'), { state: 'failed', detail: 'daemon is shutting down (DAEMON-410)' });
    const redo = await w.req('POST', '/analysis/redo', JSON.stringify({ work_item_id: 'wi_x', project: 'proj' }));
    assert.equal(redo.code, 410, redo.body);
  } finally {
    await w.dispose();
  }
});
test('a restarted station releases the analysis rounds its previous run journaled', T, async () => {
  const hub = new Hub();
  const w1 = await new World({ hub }).start();
  let w2: World | null = null;
  try {
    hub.ticket('wi_restart', body, { status: 'draft' });
    await w1.face.rounds.register('wi_restart', 'ana_0000000000000002');
    assert.ok(hub.roundOf('wi_restart'));
    await w1.close();
    assert.ok(hub.roundOf('wi_restart'), 'the closed station leaves the lease held');
    w2 = await new World({ hub, dataDir: w1.dataDir, ws: w1.ws, wf: w1.wf }).start();
    await waitFor('the journaled round released', () => hub.roundOf('wi_restart') === undefined);
  } finally {
    await w2?.dispose();
    await w1.dispose();
  }
});
test('a decision in flight keeps its round through a renewal tick, and releases it after', T, async () => {
  const hub = new Hub();
  hub.clockMs = Date.parse('2026-12-07T09:00:00Z');
  const w = await new World({ hub }).start();
  try {
    hub.ticket('wi_hold', body, { status: 'draft' });
    await w.face.rounds.register('wi_hold', 'ana_0000000000000003');
    w.face.deciding('wi_hold');
    await w.face.rounds.tick();
    assert.ok(hub.roundOf('wi_hold'), 'the renewal keeps a round a decision still uses');
    w.face.decided('wi_hold');
    await w.face.rounds.tick();
    assert.equal(hub.roundOf('wi_hold'), undefined, 'the next tick releases it');
  } finally {
    await w.dispose();
  }
});
