import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AihubClient } from '@polyforge/hub';
import { submitReady } from '../src/verbs/submit/ops.ts';

interface Call {
  op: string;
  arg: Record<string, unknown>;
}

class FakeHub {
  calls: Call[] = [];
  status = 'draft';
  content = '';
  updated_at = '2026-12-07T09:00:00Z';
  refuseDependency = false;

  async getWorkItem(id: string): Promise<any> {
    this.calls.push({ op: 'get', arg: { id } });
    return { id: 'wi_1', slug: 'alpha#1', project: 'alpha', status: this.status, content: this.content, updated_at: this.updated_at };
  }
  async addDependency(blocking: string, blocked: string, kind: string): Promise<any> {
    this.calls.push({ op: 'dependency', arg: { blocking, blocked, kind } });
    if (this.refuseDependency) throw new Error('dependency refused');
    return { dependencies: [] };
  }
  async patchWorkItem(id: string, body: Record<string, unknown>): Promise<Buffer | null> {
    this.calls.push({ op: 'patch', arg: { id, ...body } });
    if (typeof body.content === 'string') this.content = body.content;
    const t = body.transition as { to?: string } | undefined;
    if (t?.to) this.status = t.to;
    return null;
  }
  async transitionWorkItem(id: string, body: Record<string, unknown>): Promise<Buffer | null> {
    this.calls.push({ op: 'transition', arg: { id, ...body } });
    const to = body.to as string | undefined;
    if (to) this.status = to;
    return null;
  }
}

const marked = [
  '## 背景', '', 'x', '',
  '## 分析', '',
  '<!-- pf:auto-analysis task_1 unconfirmed -->', '',
  '### 1. 改动范围', '', '估算：app 新增 0 个文件、修改 1 个文件、单元 1 个', '组件：1 个（core）', '底层：否（x）', '涉及路径：app:a.ts', '',
  '### 4. 与其他未完成票的依赖或冲突', '', '依赖：after #7', '',
  '### 8. 问人清单', '', '- [改变产品行为] 默认开还是关？选项：A 开／B 关；推荐：B', '',
].join('\n');

const asHub = (h: FakeHub): AihubClient => h as unknown as AihubClient;

test('submitReady accepts the analysis and moves to ready in one PATCH, edges first, with expected_updated_at', async () => {
  const hub = new FakeHub();
  hub.content = marked;
  await submitReady(asHub(hub), 'wi_1', 'alpha#1');
  assert.deepEqual(hub.calls.map((c) => c.op), ['get', 'dependency', 'patch']);
  assert.deepEqual(hub.calls[1]!.arg, { blocking: 'alpha#7', blocked: 'wi_1', kind: 'blocks' });
  const patch = hub.calls[2]!.arg;
  assert.deepEqual(patch.transition, { from: 'draft', to: 'ready', note: 'pf submit' });
  assert.equal(patch.expected_updated_at, '2026-12-07T09:00:00Z');
  assert.ok(!String(patch.content).includes('pf:auto-analysis'), 'the marker is gone in the same write');
  assert.match(String(patch.content), /## 已定\n\n- 按建议（\d{4}-\d{2}-\d{2}，owner）：默认开还是关？选项：A 开／B 关；推荐：B/);
});

test('submitReady on a waiting AI-started ticket carries approve in that same write', async () => {
  const hub = new FakeHub();
  hub.status = 'needs_owner';
  hub.content = marked;
  await submitReady(asHub(hub), 'wi_1', 'alpha#1', true);
  const patch = hub.calls.find((c) => c.op === 'patch')!.arg;
  assert.deepEqual(patch.transition, { from: 'needs_owner', to: 'ready', note: 'pf submit', approve: true });
  assert.equal(hub.calls.filter((c) => c.op === 'transition').length, 0);
});

test('submitReady with unchanged content only moves the ticket; a refused edge stops before any move', async () => {
  const hub = new FakeHub();
  hub.status = 'needs_owner';
  hub.content = '## 分析\n\n免分析（2026-12-07，owner）\n';
  await submitReady(asHub(hub), 'wi_1', 'alpha#1');
  assert.deepEqual(hub.calls.map((c) => c.op), ['get', 'transition']);
  assert.deepEqual(hub.calls[1]!.arg, { id: 'wi_1', from: 'needs_owner', to: 'ready', note: 'pf submit' });

  const approved = new FakeHub();
  approved.status = 'needs_owner';
  approved.content = hub.content;
  await submitReady(asHub(approved), 'wi_1', 'alpha#1', true);
  assert.deepEqual(approved.calls.slice(1), [{ op: 'patch', arg: { id: 'wi_1', transition: { from: 'needs_owner', to: 'ready', note: 'pf submit', approve: true } } }]);

  const refused = new FakeHub();
  refused.content = marked;
  refused.refuseDependency = true;
  await assert.rejects(submitReady(asHub(refused), 'wi_1', 'alpha#1'), /依赖 line names alpha#7.*was not confirmed/);
  assert.equal(refused.calls.filter((c) => c.op === 'patch' || c.op === 'transition').length, 0);
});
