import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keptReads } from '../src/index.ts';

test('keptReads deduplicates in-flight reads and reuses successful results until ttl expires', async () => {
  let now = 1000;
  let calls = 0;
  let release!: (value: { value: number }) => void;
  const shared = keptReads(() => now);

  const first = shared(['k', 1], 10_000, () => {
    calls++;
    return new Promise<{ value: number }>(resolve => {
      release = resolve;
    });
  });
  const second = shared(['k', 1], 10_000, () => {
    calls++;
    return Promise.resolve({ value: 99 });
  });
  assert.equal(calls, 1);
  release({ value: 42 });
  assert.deepEqual(await Promise.all([first, second]), [{ value: 42 }, { value: 42 }]);

  now = 10_999;
  const third = await shared(['k', 1], 10_000, async () => {
    calls++;
    return { value: 7 };
  });
  assert.deepEqual(third, { value: 42 });
  assert.equal(calls, 1);

  now = 11_000;
  const fourth = await shared(['k', 1], 10_000, async () => {
    calls++;
    return { value: 7 };
  });
  assert.deepEqual(fourth, { value: 7 });
  assert.equal(calls, 2);
});

test('keptReads forgets entries that return failure, issue, or reject', async () => {
  let now = 1000;
  let calls = 0;
  const shared = keptReads(() => now);

  const failed = await shared(['fail'], 10_000, async () => {
    calls++;
    return { failure: { reason: 'down' } };
  });
  assert.deepEqual(failed, { failure: { reason: 'down' } });

  const recovered = await shared(['fail'], 10_000, async () => {
    calls++;
    return { value: 'ok' };
  });
  assert.deepEqual(recovered, { value: 'ok' });
  assert.equal(calls, 2);

  const withIssue = await shared(['issue'], 10_000, async () => {
    calls++;
    return { issue: { reason: 'old' } };
  });
  assert.deepEqual(withIssue, { issue: { reason: 'old' } });

  const afterIssue = await shared(['issue'], 10_000, async () => {
    calls++;
    return { tickets: [] };
  });
  assert.deepEqual(afterIssue, { tickets: [] });
  assert.equal(calls, 4);

  await assert.rejects(() => shared(['err'], 10_000, async () => {
    calls++;
    throw new Error('boom');
  }), /boom/);

  const afterError = await shared(['err'], 10_000, async () => {
    calls++;
    return { value: 'good' };
  });
  assert.deepEqual(afterError, { value: 'good' });
  assert.equal(calls, 6);
});
