import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import type { Live } from './run-world.ts';

export function holdStopRetries(t: TestContext) {
  const realSetTimeout = globalThis.setTimeout;
  const retries: (() => void)[] = [];
  t.mock.method(globalThis, 'setTimeout', ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 1_000 && /[/\\]service[/\\]started\.[jt]s:/.test(new Error().stack ?? '')) {
      retries.push(() => fn(...args));
      return {
        unref() {
          return this;
        },
      } as unknown as NodeJS.Timeout;
    }
    return realSetTimeout(fn, ms, ...args);
  }) as typeof globalThis.setTimeout);

  return {
    async fire() {
      assert.ok(retries.length > 0, 'expected stopStarted to schedule a retry timer');
      for (const run of retries.splice(0)) run();
      await new Promise<void>(done => setImmediate(done));
      await new Promise<void>(done => realSetTimeout(done, 0));
    },
  };
}

export async function exitWhileBusy(
  t: TestContext,
  step: Live,
  interject: () => Promise<{ taken: Promise<unknown>; free(): void }>,
  resume: () => Promise<unknown>,
) {
  const { taken, free } = await interject();
  const retry = holdStopRetries(t);
  step.exit();
  await eventually(resume);
  free();
  await taken;
  return retry;
}
