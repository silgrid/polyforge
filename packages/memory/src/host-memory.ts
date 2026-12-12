import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The event stream's host-wide frame after an OOM kill (README「Event stream」); `limitMiB` is null without a limit. */
export type HostMemoryFrame = { type: 'host-memory'; oomKills: number; limitMiB: number | null };

/** The container's own cgroup under Docker's default private cgroup namespace on cgroup v2. */
export const hostCgroup = '/sys/fs/cgroup';
export const hostMemoryIntervalMs = 10_000;

/** The `oom_kill` count of a cgroup v2 `memory.events` text; undefined when it has none. */
export function oomKillCount(text: string): number | undefined {
  const count = /^oom_kill (\d+)$/m.exec(text)?.[1];
  return count === undefined ? undefined : Number(count);
}

/** `memory.max` in whole MiB; null for `max` or anything unreadable. */
export function memoryLimitMiB(text: string): number | null {
  const bytes = /^(\d+)\n?$/.exec(text)?.[1];
  return bytes === undefined ? null : Math.floor(Number(bytes) / 1024 / 1024);
}

const read = (path: string) => readFile(path, 'utf8').catch(() => undefined);

/**
 * Watches the cgroup's OOM kills: the first read is the baseline, and each later read that finds the `oom_kill` count
 * grown calls `notify` once with the new count. Without a cgroup v2 `memory.events` there (cgroup v1, outside a
 * container) it reads nothing more and never notifies. `ready` tells whether it watches.
 */
export function watchHostMemory(notify: (frame: HostMemoryFrame) => void,
  { cgroup = hostCgroup, intervalMs = hostMemoryIntervalMs }: { cgroup?: string; intervalMs?: number } = {}) {
  let seen: number | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let checking = Promise.resolve();
  const count = async () => oomKillCount(await read(join(cgroup, 'memory.events')) ?? '');

  async function once(): Promise<void> {
    const kills = await count();
    if (stopped || kills === undefined || seen === undefined) return;
    const grew = kills > seen;
    seen = kills;
    if (grew) notify({ type: 'host-memory', oomKills: kills, limitMiB: memoryLimitMiB(await read(join(cgroup, 'memory.max')) ?? '') });
  }

  const ready = count().then(kills => {
    if (kills === undefined || stopped) return false;
    seen = kills;
    // A failing notify loses that notice; it never stops the service or the watch.
    timer = setInterval(() => void check().catch(() => undefined), intervalMs);
    timer.unref();
    return true;
  });

  /** One read now; reads never overlap, so one growth notifies once. */
  function check(): Promise<void> {
    checking = checking.then(once, once);
    return checking;
  }

  return {
    ready,
    check,
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}
