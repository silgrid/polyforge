// abortableSleep's contract: resolves when the time is up, rejects with an AbortError the moment the signal aborts
// (an already-aborted one at once), and leaves no abort listener behind either way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { abortableSleep } from '../src/wait/index.ts';

const isAbortError = (err: unknown): boolean => err instanceof Error && err.name === 'AbortError';

test('abortableSleep: resolves after ms and drops its abort listener', async () => {
  const ac = new AbortController();
  const t0 = Date.now();
  const p = abortableSleep(30, ac.signal);
  assert.equal(getEventListeners(ac.signal, 'abort').length, 1);
  await p;
  assert.ok(Date.now() - t0 >= 25, 'waited the time out');
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
});

test('abortableSleep: no signal waits the time out', async () => {
  const t0 = Date.now();
  await abortableSleep(20);
  assert.ok(Date.now() - t0 >= 15);
});

test('abortableSleep: an already-aborted signal rejects at once', async () => {
  const ac = new AbortController();
  const reason = new Error('stop');
  ac.abort(reason);
  const t0 = Date.now();
  await assert.rejects(abortableSleep(10_000, ac.signal), (err: Error) => isAbortError(err) && err.cause === reason);
  assert.ok(Date.now() - t0 < 1000);
});

test('abortableSleep: an abort mid-wait rejects at once and drops its listener', async () => {
  const ac = new AbortController();
  const t0 = Date.now();
  const p = abortableSleep(10_000, ac.signal);
  setTimeout(() => ac.abort(), 10);
  await assert.rejects(p, isAbortError);
  assert.ok(Date.now() - t0 < 1000, 'ended by the abort, not the timer');
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
});

test('abortableSleep: a non-positive ms resolves on the next timer tick', async () => {
  await abortableSleep(0);
  await abortableSleep(-5, new AbortController().signal);
});
