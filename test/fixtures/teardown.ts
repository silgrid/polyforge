import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

type Context = { after(fn: () => unknown): void };
type Step = { run: () => unknown; timeout?: number };

const teardowns = new WeakMap<Context, Step[]>();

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

// SIGKILL, wait for the exit, then close the pipes: a process it started may still hold them.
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

export async function eventually(check: () => unknown, timeout = 20_000): Promise<void> {
  for (const end = Date.now() + timeout; ; await delay(50)) {
    try { return void await check(); } catch (error) { if (Date.now() > end) throw error; }
  }
}
