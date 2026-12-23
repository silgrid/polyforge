// enqueue.test.ts — the host dispatches no preparation tasks: enqueue, redo, queue file and unmounted routes.
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ANALYSIS_ROUTES } from '../../src/analysis/index.ts';
import { T, World } from './fixtures.ts';
const body = '## 背景\n\nthe ticket body\n\n## 验收\n\n- AC1 it works\n';
const report = (item1: string, est = '估算：app 新增 1 个文件、修改 2 个文件、单元 2 个') => ['### 1. 改动范围', '', '- src/a.ts', '', est, item1 + '涉及路径：app:src/a.ts', '', '### 2. 验收', '', '- AC1 运行 (proof: `go test ./x`, run in app; expect: PASS) [能失败]', '', '### 3. 断言旧行为的已有测试与文档', '', '无', '', '### 4. 与其他未完成票的依赖或冲突', '', '无', '', '### 5. 相关记忆', '', '无', '', '### 6. 风险', '', '无', '', '### 7. 已定（原型验证）', '', '无', '', '### 8. 问人清单', '', '无', '', '### 9. 建议车道', '', '建议车道：develop', '', '改的是代码', '', '### 何时必须交回', '', '无'].join('\n');
test('the two task-only routes are not mounted', T, () => {
  const paths = ANALYSIS_ROUTES.map((r) => `${r.method} ${r.path}`);
  assert.equal(paths.includes('POST /task/analysis-write'), false, paths.join(', '));
  assert.equal(paths.includes('GET /task/work-items'), false, paths.join(', '));
  assert.ok(paths.includes('POST /analysis/enqueue') && paths.includes('POST /analysis/redo'));
});
test('enqueue without an analysis answers failed and spawns no task; startup removes the retired queue file', T, async () => {
  const w = new World();
  try {
    const file = join(w.dataDir, 'analysis-queue.json');
    writeFileSync(file, '{"version":1,"entries":[]}');
    await w.start();
    assert.equal(existsSync(file), false);
    w.hub.ticket('wi_p', body, { status: 'draft' });
    const r = await w.enqueue('wi_p');
    assert.equal(r.state, 'failed');
    assert.match(r.detail ?? '', /先在会话里写好分析/);
    assert.match(r.detail ?? '', /pf file edit <票> --content @<文件> --bundle <当前车道>/);
    assert.match(r.detail ?? '', /转「等你确认」/);
    assert.equal((r.detail ?? '').includes('再提交'), false);
    assert.equal(w.hub.tickets.get('wi_p')!.status, 'draft');
    assert.equal(w.runner.calls.length, 0);
    assert.equal((await w.tasks.list()).length, 0);
  } finally { await w.dispose(); }
});
test('enqueue with a hand-written analysis decides needs_owner and writes its facts, with no task', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_p', body + '\n## 分析\n\n' + report('组件：2 个（app:web、core）\n底层：是（改了存储 schema）\n'), { status: 'draft' });
    assert.deepEqual(await w.enqueue('wi_p'), { state: 'decided', outcome: 'needs_owner' });
    const t = w.hub.tickets.get('wi_p')!;
    assert.equal(t.status, 'needs_owner');
    assert.deepEqual(t.attrs, { components: ['app:core', 'app:web'], foundational: true });
    assert.equal(w.runner.calls.length, 0);
    assert.equal((await w.tasks.list()).length, 0);
    assert.equal(w.hub.roundOf('wi_p'), undefined);
    const big = report('组件：1 个（core）\n底层：否（x）\n', '估算：app 新增 15 个文件、修改 10 个文件、单元 6 个') + '\n\n### 方案\n\n先做 A。\n';
    w.hub.ticket('wi_p2', body + '\n## 分析\n\n' + big, { status: 'draft' });
    assert.deepEqual(await w.enqueue('wi_p2'), { state: 'decided', outcome: 'needs_owner' });
    assert.equal(w.hub.tickets.get('wi_p2')!.status, 'needs_owner');
    assert.equal((await w.tasks.list()).length, 0);
  } finally { await w.dispose(); }
});
test('redo is refused with its reason and leaves the ticket alone', T, async () => {
  const w = await new World().start();
  try {
    const content = body + '\n## 分析\n\n' + report('组件：1 个（core）\n底层：否（x）\n');
    w.hub.ticket('wi_p', content, { status: 'ready' });
    const r = await w.req('POST', '/analysis/redo', JSON.stringify({ work_item_id: 'wi_p', project: 'proj' }));
    assert.equal(r.code, 409, r.body);
    assert.match(r.json.detail, /重新分析已停用/);
    assert.match(r.json.detail, /pf file edit <票> --content @<文件> --bundle <当前车道>/);
    assert.match(r.json.detail, /转「等你确认」/);
    assert.equal(w.hub.content('wi_p'), content);
    assert.equal((await w.tasks.list()).length, 0);
  } finally { await w.dispose(); }
});
test('a draft with the old auto-analysis unconfirmed marker is decided and its facts written', T, async () => {
  const w = await new World().start();
  try {
    const marker = '<!-- pf:auto-analysis task_00000000000000aa unconfirmed -->\n\n';
    w.hub.ticket('wi_p', body + '\n## 分析\n\n' + marker + report('组件：1 个（core）\n底层：否（x）\n'), { status: 'draft' });
    assert.deepEqual(await w.enqueue('wi_p'), { state: 'decided', outcome: 'needs_owner' });
    const t = w.hub.tickets.get('wi_p')!;
    assert.equal(t.status, 'needs_owner');
    assert.deepEqual(t.attrs, { components: ['app:core'], foundational: false });
  } finally { await w.dispose(); }
});
test('a canceled or completed ticket without an analysis answers not_needed', T, async () => {
  for (const status of ['canceled', 'done']) {
    const w = await new World().start();
    try {
      w.hub.ticket('wi_p', body, { status });
      assert.equal((await w.enqueue('wi_p')).state, 'not_needed', status);
    } finally { await w.dispose(); }
  }
});
