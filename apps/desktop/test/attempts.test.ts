// carries: apps/desktop/src/main/attempts.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAttempts } from '../src/main/attempts.ts';

const id = 'attempt-0123456789';

/** A task that stays open until `finish`. */
function held() {
  let finish!: () => void;
  let signal: AbortSignal | undefined;
  const open = new Promise<void>(resolve => { finish = resolve; });
  return { finish, task: (given?: AbortSignal) => { signal = given; return open; }, get signal() { return signal; } };
}

test('an id names one attempt at a time and is free again once it ends', async () => {
  const attempts = createAttempts<string>();
  const first = held(), second = held(), third = held();
  const running = attempts.run('page', id, first.task);
  const twin = attempts.run('page', id, second.task);
  assert.equal(second.signal, undefined);
  first.finish(); second.finish();
  await Promise.all([running, twin]);
  const again = attempts.run('page', id, third.task);
  attempts.abandon('page', id);
  assert.equal(first.signal?.aborted, false);
  assert.equal(third.signal?.aborted, true);
  third.finish();
  await again;
});

test('only the page that started an attempt abandons it', async () => {
  const attempts = createAttempts<string>();
  const adding = held();
  const running = attempts.run('page', id, adding.task);
  attempts.abandon('other page', id);
  assert.equal(adding.signal?.aborted, false);
  attempts.abandon('page', id);
  assert.equal(adding.signal?.aborted, true);
  adding.finish();
  await running;
});

test('the launcher and the host pages keep apart: neither abandons the other\'s attempt', async () => {
  const launcher = createAttempts<string>(), pages = createAttempts<string>();
  const fromLauncher = held(), fromPage = held();
  const running = [launcher.run('launcher', id, fromLauncher.task), pages.run('page', id, fromPage.task)];
  launcher.abandon('launcher', id);
  assert.equal(fromLauncher.signal?.aborted, true);
  assert.equal(fromPage.signal?.aborted, false);
  fromLauncher.finish(); fromPage.finish();
  await Promise.all(running);
});
