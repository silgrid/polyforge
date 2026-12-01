import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { IpcRenderer } from 'electron';
import {
  exposedLocalUpdates, finishUpdate, LOCAL_UPDATE_PENDING, LOCAL_UPDATE_PHASE, LOCAL_UPDATE_RESULT, retryUntil,
} from '../src/main/local-update.ts';
import type { LocalUpdateResult } from '../src/shared/local-workstation-bridge.ts';

test('a Bundle update keeps the window and reloads it; only an image switch opens a new window', () => {
  assert.deepEqual(finishUpdate({ status: 'switched', kind: 'bundle', message: '本地工作站已更新到 v0.4.0。' }),
    { action: 'reload', result: { status: 'switched', message: '本地工作站已更新到 v0.4.0。' } });
  assert.deepEqual(finishUpdate({ status: 'rolled-back', kind: 'bundle', message: '已恢复更新前的版本。' }),
    { action: 'reload', result: { status: 'rolled-back', message: '已恢复更新前的版本。' } });
  assert.deepEqual(finishUpdate({ status: 'switched', kind: 'image', message: '本地工作站已更新到 0.4.0。' }),
    { action: 'reopen', result: { status: 'switched', message: '本地工作站已更新到 0.4.0。' } });
  assert.deepEqual(finishUpdate({ status: 'rolled-back', kind: 'image', message: '已恢复原镜像与卷。' }),
    { action: 'reopen', result: { status: 'rolled-back', message: '已恢复原镜像与卷。' } });
});

test('an update that changed nothing is shown on the current page; an unconfirmed one goes to the launcher', () => {
  for (const status of ['unchanged', 'failed', 'cancelled'] as const) {
    assert.deepEqual(finishUpdate({ status, message: status }), { action: 'notify', result: { status, message: status } });
  }
  assert.deepEqual(finishUpdate({ status: 'recovery-required', message: '更新结果无法确认。' }),
    { action: 'recover', message: '更新结果无法确认。' });
});

function clock() {
  let time = 0;
  return { now: () => time, wait: async (ms: number) => { time += ms; } };
}

test('the sign-in after a Bundle restart is retried until the service answers', async () => {
  let calls = 0;
  const attempt = async () => {
    if (++calls < 4) throw new Error('not ready');
    return true;
  };
  assert.equal(await retryUntil(attempt, () => false, { timeoutMs: 10_000, intervalMs: 500, ...clock() }), true);
  assert.equal(calls, 4);
});

test('the sign-in retry gives up with the last failure once its time is up', async () => {
  let calls = 0;
  await assert.rejects(retryUntil(async () => { throw new Error(`attempt ${++calls}`); }, () => false,
    { timeoutMs: 2_000, intervalMs: 500, ...clock() }), /attempt 5/);
});

test('the sign-in retry stops quietly once the window or the workstation is gone', async () => {
  let stopped = false;
  let calls = 0;
  const result = await retryUntil(async () => {
    calls++;
    stopped = true;
    throw new Error('closed');
  }, () => stopped, { timeoutMs: 10_000, intervalMs: 500, ...clock() });
  assert.equal(result, undefined);
  assert.equal(calls, 1);
});

// A stand-in for ipcRenderer: the test plays the main process.
function fakeIpc(pending: LocalUpdateResult | null = null) {
  const sent: string[] = [];
  const ipc = Object.assign(new EventEmitter(), {
    sendSync(channel: string) { sent.push(channel); return channel === LOCAL_UPDATE_PENDING ? pending : undefined; },
  });
  // Deferred work runs when the test says so, like the microtask after the page's subscribe call.
  const deferred: (() => void)[] = [];
  const defer = (run: () => void) => { deferred.push(run); };
  const settle = () => { for (const run of deferred.splice(0)) run(); };
  return { ipc: ipc as unknown as IpcRenderer & EventEmitter, sent, defer, settle };
}

test('the page that an update reloaded gets that outcome once, even after a StrictMode remount', () => {
  const outcome: LocalUpdateResult = { status: 'switched', message: '本地工作站已更新到 v0.4.0。' };
  const { ipc, sent, defer, settle } = fakeIpc(outcome);
  const events = exposedLocalUpdates(ipc, defer);
  assert.deepEqual(sent, [LOCAL_UPDATE_PENDING]);
  const first: LocalUpdateResult[] = [];
  const second: LocalUpdateResult[] = [];
  events.onUpdateResult(result => first.push(result))();
  events.onUpdateResult(result => second.push(result));
  settle();
  assert.deepEqual([first, second], [[], [outcome]]);
  const later: LocalUpdateResult[] = [];
  events.onUpdateResult(result => later.push(result));
  settle();
  assert.deepEqual(later, []);
  assert.deepEqual(sent, [LOCAL_UPDATE_PENDING]);
});

test('an outcome reaches the current subscribers at once, or waits for the next one', () => {
  const { ipc, defer, settle } = fakeIpc();
  const events = exposedLocalUpdates(ipc, defer);
  const seen: LocalUpdateResult[] = [];
  const stop = events.onUpdateResult(result => seen.push(result));
  settle();
  ipc.emit(LOCAL_UPDATE_RESULT, {}, { status: 'unchanged', message: '当前没有可用的本地工作站更新。' });
  assert.deepEqual(seen, [{ status: 'unchanged', message: '当前没有可用的本地工作站更新。' }]);
  stop();
  ipc.emit(LOCAL_UPDATE_RESULT, {}, { status: 'cancelled', message: '' });
  assert.equal(seen.length, 1);
  const next: LocalUpdateResult[] = [];
  events.onUpdateResult(result => next.push(result));
  settle();
  assert.deepEqual(next, [{ status: 'cancelled', message: '' }]);
});

test('update steps reach the page while it listens', () => {
  const { ipc, defer } = fakeIpc();
  const events = exposedLocalUpdates(ipc, defer);
  const steps: string[] = [];
  const stop = events.onUpdatePhase(phase => steps.push(`${phase.step}:${phase.text}`));
  ipc.emit(LOCAL_UPDATE_PHASE, {}, { step: 'checking', text: '正在检查本地工作站更新…' });
  ipc.emit(LOCAL_UPDATE_PHASE, {}, { step: 'reloading', text: '正在刷新工作站界面…' });
  stop();
  ipc.emit(LOCAL_UPDATE_PHASE, {}, { step: 'checking', text: 'late' });
  assert.deepEqual(steps, ['checking:正在检查本地工作站更新…', 'reloading:正在刷新工作站界面…']);
  assert.equal(ipc.listenerCount(LOCAL_UPDATE_PHASE), 0);
});
