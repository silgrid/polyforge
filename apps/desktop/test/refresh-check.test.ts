import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { prepareRefresh, registerRefreshParticipant, type RefreshParticipant } from '../src/renderer/refresh-check.ts';
const cleanups: (() => void)[] = [];
function register(p: RefreshParticipant) { const off = registerRefreshParticipant(p); cleanups.push(off); return off; }
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
test('flushes dirty participants in order and reports ready', async () => {
  const order: string[] = []; let a = true, b = true;
  register({ id: 'a', dirty: () => a, flush: async () => { order.push('a'); await Promise.resolve(); a = false; return true; } });
  register({ id: 'b', dirty: () => b, flush: async () => { order.push('b'); b = false; return true; } });
  assert.deepEqual(await prepareRefresh(), { ok: true }); assert.deepEqual(order, ['a', 'b']);
});
test('flush false or exception blocks without throwing and still flushes the rest', async () => {
  const seen: string[] = [];
  register({ id: 'files:dr_1', dirty: () => true, flush: async () => { seen.push('fail'); return false; } });
  register({ id: 'composer:win_1', dirty: () => true, flush: async () => { seen.push('boom'); throw new Error('broken'); } });
  register({ id: 'last', dirty: () => true, flush: async () => { seen.push('last'); return true; } });
  const result = await prepareRefresh(); assert.equal(result.ok, false);
  if (!result.ok) { assert.match(result.reason, /文件栏/); assert.match(result.reason, /会话输入/); assert.match(result.reason, /手动刷新/); assert.doesNotMatch(result.reason, /files:|dr_1|composer:|win_1/); }
  assert.deepEqual(seen, ['fail', 'boom', 'last']);
});
test('a dirty participant without flush blocks until cleaned', async () => {
  let dirty = true; register({ id: 'workflow-copy:wf_2', dirty: () => dirty }); register({ id: 'workflow-session:wf_2', dirty: () => dirty });
  const blocked = await prepareRefresh(); assert.equal(blocked.ok, false);
  if (!blocked.ok) { assert.deepEqual(blocked.parts, ['工作流副本有未保存改动', '工作流会话回复中']); assert.match(blocked.reason, /工作流副本有未保存改动/); assert.match(blocked.reason, /工作流会话回复中/); assert.doesNotMatch(blocked.reason, /workflow-copy|workflow-session|wf_2/); }
  dirty = false; assert.deepEqual(await prepareRefresh(), { ok: true });
});
test('duplicate registration shares one slot and unregister is idempotent', async () => {
  let dirty = true, flushes = 0;
  const p: RefreshParticipant = { id: 'dup', dirty: () => dirty, flush: async () => { flushes++; dirty = false; return true; } };
  const off1 = register(p), off2 = register(p);
  assert.deepEqual(await prepareRefresh(), { ok: true }); assert.equal(flushes, 1);
  off1(); off1(); off2(); dirty = true;
  assert.deepEqual(await prepareRefresh(), { ok: true }); assert.equal(flushes, 1);
});
test('concurrent prepare calls serialize so each participant flushes once', async () => {
  let dirty = true, flushes = 0; let release!: (value: boolean) => void;
  const gate = new Promise<boolean>(resolve => { release = resolve; });
  register({ id: 'slow', dirty: () => dirty, flush: () => { flushes++; return gate.then(ok => { if (ok) dirty = false; return ok; }); } });
  const first = prepareRefresh(), second = prepareRefresh();
  release(true); assert.deepEqual(await Promise.all([first, second]), [{ ok: true }, { ok: true }]); assert.equal(flushes, 1);
});
test('participants registered or cancelled during flush are read from the latest set', async () => {
  const order: string[] = []; let aDirty = true, newDirty = true; let offGone!: () => void;
  register({ id: 'a', dirty: () => aDirty, flush: async () => {
    order.push('a'); aDirty = false; offGone();
    register({ id: 'new', dirty: () => newDirty, flush: async () => { order.push('new'); newDirty = false; return true; } });
    return true;
  } });
  offGone = register({ id: 'gone', dirty: () => true });
  assert.deepEqual(await prepareRefresh(), { ok: true }); assert.deepEqual(order, ['a', 'new']);
});
