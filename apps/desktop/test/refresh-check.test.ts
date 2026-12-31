import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { prepareRefresh, registerRefreshParticipant, type RefreshParticipant } from '../src/renderer/refresh-check.ts';
const cleanups: (() => void)[] = [];
function register(p: RefreshParticipant) { const off = registerRefreshParticipant(p); cleanups.push(off); return off; }
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
test('a dirty participant blocks until cleaned', async () => {
  let dirty = true; register({ id: 'workflow-copy:wf_2', dirty: () => dirty }); register({ id: 'workflow-session:wf_2', dirty: () => dirty });
  const blocked = await prepareRefresh(); assert.equal(blocked.ok, false);
  if (!blocked.ok) { assert.deepEqual(blocked.parts, ['工作流副本有未保存改动', '工作流会话回复中']); assert.match(blocked.reason, /工作流副本有未保存改动/); assert.match(blocked.reason, /工作流会话回复中/); assert.doesNotMatch(blocked.reason, /workflow-copy|workflow-session|wf_2/); }
  dirty = false; assert.deepEqual(await prepareRefresh(), { ok: true });
});
test('duplicate registration shares one slot and unregister is idempotent', async () => {
  const p: RefreshParticipant = { id: '文件栏', dirty: () => true };
  const off1 = register(p), off2 = register(p);
  const blocked = await prepareRefresh(); assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.deepEqual(blocked.parts, ['文件栏']);
  off1(); off1(); off2();
  assert.deepEqual(await prepareRefresh(), { ok: true });
});
test('unsaved text of an agent and of a skill are named apart', async () => {
  register({ id: '智能体内容', dirty: () => true });
  register({ id: '技能内容', dirty: () => true });
  const blocked = await prepareRefresh();
  assert.equal(blocked.ok, false);
  assert.deepEqual(!blocked.ok && blocked.parts, ['智能体内容', '技能内容']);
});
