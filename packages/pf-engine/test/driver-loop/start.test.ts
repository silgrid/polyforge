// The driver's agent handle (polyforge#286 dev.29 D2c, Go start_test.go): terminate joins run()'s exit, is
// bounded, and the exit signal fires once run() returned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Handle, finishHandle } from '../../src/driver/loop/start.ts';

// Go: TestTerminateJoinsDriverExit — terminate must wait (bounded) until the driver actually returned.
test('TestTerminateJoinsDriverExit', { timeout: 10_000 }, async () => {
  let cancelled = false;
  const h = new Handle(null, () => (cancelled = true), 'driver-1');
  const canceled = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  let closed = false;
  setTimeout(() => {
    closed = true;
    finishHandle(h, canceled);
  }, 150);
  const start = Date.now();
  await h.terminate(5_000); // a cancellation is a clean exit
  assert.ok(cancelled, 'terminate cancels the run');
  assert.ok(Date.now() - start >= 140, 'terminate returned before the driver exited');
  assert.ok(closed);
  assert.equal(h.done(), true);
  assert.equal(h.alive(), false);
  await h.exit();
});

// Go: TestTerminateBoundedWhenDriverNeverExits — a wedged driver answers the bound, loudly.
test('TestTerminateBoundedWhenDriverNeverExits', { timeout: 10_000 }, async () => {
  const h = new Handle(null, () => undefined, 'driver-1');
  await assert.rejects(h.terminate(40), /^Error: driver: did not exit within 40ms$/);
  assert.equal(h.alive(), true);
});

test('terminate answers a run error that is not the cancellation', { timeout: 10_000 }, async () => {
  const h = new Handle(null, () => undefined, 'driver-3');
  const boom = new Error('driver: execution init failed: disk full');
  finishHandle(h, boom);
  await assert.rejects(h.terminate(1_000), (e) => e === boom);
  assert.equal(h.startedAt(), 'driver-3');
  assert.equal(h.pid(), process.pid);
});

test('a handle without a driver refuses owner messages (Go errNoDriver)', { timeout: 10_000 }, async () => {
  const h = new Handle(null, () => undefined, 'driver-1');
  await assert.rejects(
    h.ownerMessage(AbortSignal.timeout(1_000), 'hi', 'owner'),
    /^Error: driver: no driver runs this work item: its lane snapshot targets another workflow contract version \(blocked, kind contract\)$/,
  );
});
