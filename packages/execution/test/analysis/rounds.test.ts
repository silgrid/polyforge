// rounds.test.ts — one analysis round per ticket across machines, over the fake AIHub's `analysis` lease.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hub, T, World } from './fixtures.ts';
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
