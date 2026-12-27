// One teardown per test. node:test runs a test's t.after hooks in the order they were
// registered and stops at the first one that throws: a temp dir's removal, registered first, ran while the processes
// and servers registered after it still wrote into it, and when it threw (ENOTEMPTY) they were never stopped and held
// the test file open until the run's watchdog. later(t, step) collects one test's steps instead and runs them once the
// test is over, passed or failed, in reverse order (what was set up first is undone last), each one even when an
// earlier one threw; the errors are thrown at the end.
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

type Context = { after(fn: () => unknown): void };
type Step = { run: () => unknown; timeout?: number };

const teardowns = new WeakMap<Context, Step[]>();

/** Adds `run` to `t`'s teardown. `timeout` (ms) bounds it: an overrun is its error, and the steps after it still run. */
export function later(t: Context, run: () => unknown, { timeout }: { timeout?: number } = {}): void {
  let steps = teardowns.get(t);
  if (!steps) {
    const own: Step[] = [];
    teardowns.set(t, steps = own);
    t.after(async () => {
      const errors: unknown[] = [];
      for (const step of own.reverse()) {
        try {
          await bounded(step);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) throw errors.length === 1 ? errors[0] : new AggregateError(errors, `${errors.length} teardown steps failed`);
    });
  }
  steps.push({ run, timeout });
}

async function bounded({ run, timeout }: Step): Promise<unknown> {
  if (timeout === undefined) return run();
  let timer: NodeJS.Timeout | undefined;
  const overrun = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`a teardown step took longer than ${timeout} ms`)), timeout);
  });
  try {
    return await Promise.race([Promise.resolve().then(run), overrun]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ends `child` for a teardown step: SIGKILL unless it has ended, wait for its exit (nothing it does lands after the
 * step), then close the pipes, which a process it started may still hold.
 */
export async function stop(child: ChildProcess): Promise<void> {
  try {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  } finally {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
}

/** t.waitFor for a check that answers later: Node's own keeps polling for good, and holds the file open, when its time runs out during a check. */
export async function eventually(check: () => unknown, timeout = 20_000): Promise<void> {
  for (const end = Date.now() + timeout; ; await delay(50)) {
    try { return void await check(); } catch (error) { if (Date.now() > end) throw error; }
  }
}
