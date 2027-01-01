import { readFileSync } from 'node:fs';
import { object as record } from '@polyforge/contract';
import { errorText, failure, PfError } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';

export type AgentSessionState = {
  id: string;
  exists: boolean;
  archived?: boolean;
  awaiting?: boolean;
  busy?: boolean;
  unfinished?: boolean;
  runningOpener?: string;
};

export type DutyAdmission =
  | { outcome: 'accepted'; submitted: Promise<void> }
  | { outcome: 'deferred' }
  | { outcome: 'refused'; detail: string };

export const reasonOf = (error: unknown) => error instanceof PfError ? error.detail : errorText(error);

export function logAgentError(tag: string, error: unknown): void {
  const cause = error instanceof Error && error.cause !== undefined ? ` (${errorText(error.cause)})` : '';
  process.stderr.write(`${tag}: ${reasonOf(error)}${cause}\n`);
}

export function readSavedJson<T extends Record<string, unknown>>(file: string, unreadable: string): T {
  try {
    const parsed = record(JSON.parse(readFileSync(file, 'utf8')));
    if (parsed) return parsed as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {} as T;
  }
  throw failure(500, unreadable);
}

export function persistSavedJson(file: string, data: unknown, unavailable: string): void {
  try {
    writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
  } catch (error) {
    throw new PfError('HTTP-503', unavailable, undefined, { cause: error });
  }
}

export function createPollingLoop(options: {
  intervalMs: number;
  onStart?: () => void;
  onTick: () => Promise<void> | void;
  onError: (error: unknown) => void;
}) {
  let initial: NodeJS.Immediate | undefined;
  let interval: NodeJS.Timeout | undefined;
  let stopped = false;

  function runTick(): void {
    void Promise.resolve(options.onTick()).catch(options.onError);
  }

  function start(): void {
    if (stopped || interval) return;
    initial = setImmediate(() => {
      initial = undefined;
      if (stopped) return;
      try {
        options.onStart?.();
      } catch (error) {
        options.onError(error);
      }
      runTick();
    });
    initial.unref();
    interval = setInterval(runTick, options.intervalMs);
    interval.unref();
  }

  function stop(): void {
    stopped = true;
    clearImmediate(initial);
    clearInterval(interval);
    initial = undefined;
    interval = undefined;
  }

  return {
    start,
    stop,
    isStopped: () => stopped,
  };
}
