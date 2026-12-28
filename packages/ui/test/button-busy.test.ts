import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTION_SLOW_MS, createAction } from '../src/kit/action.ts';

test('createAction is immediately busy, single-flight, slow after 300ms and keeps failures until reset', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = createAction();
  let seen: boolean | undefined;
  const stop = store.subscribe(() => { seen = store.getSnapshot().busy; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const first = store.run(async () => { calls++; await gate; return 'done'; }, { key: 'save', slow: '正在保存…' });
  assert.equal(seen, true);
  assert.deepEqual(store.getSnapshot(), { busy: true, active: 'save', slow: '', error: '', failed: '' });
  assert.equal(await store.run(async () => { calls++; }, 'ignored'), undefined);
  assert.equal(calls, 1);
  t.mock.timers.tick(ACTION_SLOW_MS - 1);
  assert.equal(store.getSnapshot().slow, '');
  t.mock.timers.tick(1);
  assert.equal(store.getSnapshot().slow, '正在保存…');
  release();
  assert.equal(await first, 'done');
  assert.deepEqual(store.getSnapshot(), { busy: false, active: '', slow: '', error: '', failed: '' });
  stop();

  await store.run(async () => { throw new Error('连不上主机'); }, { key: 'connect', slow: '正在连接…' });
  assert.deepEqual(store.getSnapshot(), { busy: false, active: '', slow: '', error: '连不上主机', failed: 'connect' });
  await store.run(async () => { throw new Error('字段错误'); }, { key: 'field', handled: true });
  assert.equal(store.getSnapshot().error, '');
  assert.equal(store.getSnapshot().failed, '');
  await store.run(async () => 'fast', { key: 'fast', slow: '不应出现' });
  assert.deepEqual(store.getSnapshot(), { busy: false, active: '', slow: '', error: '', failed: '' });
  await store.run(async () => { throw new Error('再失败'); });
  store.clearError();
  assert.equal(store.getSnapshot().error, '');
  store.dispose();
});

test('createAction keeps the host\'s words of a failure and the result sentence of a success until the next run', async () => {
  const store = createAction();
  await store.run(async () => { throw Object.assign(new Error('没有保存'), { detail: 'pf: cas mismatch' }); }, { key: 'save', done: '已保存' });
  assert.deepEqual(store.getSnapshot(), { busy: false, active: '', slow: '', error: '没有保存', failed: 'save', detail: 'pf: cas mismatch' });
  store.clearError();
  assert.deepEqual(store.getSnapshot(), { busy: false, active: '', slow: '', error: '', failed: '' });
  await store.run(async () => {}, { key: 'save', done: '已保存' });
  assert.deepEqual(store.getSnapshot(), { busy: false, active: '', slow: '', error: '', failed: '', done: { key: 'save', text: '已保存' } });
  store.clearError();
  assert.equal(store.getSnapshot().done?.text, '已保存');
  await store.run(async () => {});
  assert.equal(store.getSnapshot().done, undefined);
  store.dispose();
});
