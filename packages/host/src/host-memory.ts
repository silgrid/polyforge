import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** `limitMiB` is null without a limit. */
export type HostMemoryFrame = { type: 'host-memory'; oomKills: number; limitMiB: number | null };

/** In a container this is its own cgroup: Docker's default is a private cgroup namespace on cgroup v2. */
export const hostCgroup = '/sys/fs/cgroup';
export const hostMemoryIntervalMs = 10_000;

/** Undefined when it has none. */
export function oomKillCount(text: string): number | undefined {
  const count = /^oom_kill (\d+)$/m.exec(text)?.[1];
  return count === undefined ? undefined : Number(count);
}

/** Null for `max` or anything unreadable. */
export function memoryLimitMiB(text: string): number | null {
  const bytes = /^(\d+)\n?$/.exec(text)?.[1];
  return bytes === undefined ? null : Math.floor(Number(bytes) / 1024 / 1024);
}

/**
 * From the `0::<path>` line of `/proc/self/cgroup`; '/' is the root itself (a container's private namespace). Undefined
 * on cgroup v1 or macOS: unsupported, never read as zero kills.
 */
export function selfCgroupPath(text: string): string | undefined {
  const row = text.split('\n').find(line => line.startsWith('0::'));
  return row === undefined ? undefined : row.slice(3);
}

const read = (path: string) => readFile(path, 'utf8').catch(() => undefined);

/**
 * Notifies once each time the `oom_kill` count grew since the first read. It watches the service's own cgroup, because
 * a native service shares the root cgroup with everything else. `ready` tells whether it can watch at all.
 */
export function watchHostMemory(notify: (frame: HostMemoryFrame) => void,
  { cgroup = hostCgroup, proc = '/proc', intervalMs = hostMemoryIntervalMs }: { cgroup?: string; proc?: string; intervalMs?: number } = {}) {
  let seen: number | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let checking = Promise.resolve();
  // Resolved once and kept.
  let self: string | undefined;

  const locate = async () => self ??= selfCgroupPath(await read(join(proc, 'self', 'cgroup')) ?? '');
  const count = async () => {
    const path = await locate();
    return path === undefined ? undefined : oomKillCount(await read(join(cgroup, path, 'memory.events')) ?? '');
  };

  async function once(): Promise<void> {
    const path = await locate();
    const kills = path === undefined ? undefined : oomKillCount(await read(join(cgroup, path, 'memory.events')) ?? '');
    if (stopped || kills === undefined || seen === undefined || path === undefined) return;
    const grew = kills > seen;
    seen = kills;
    if (grew) notify({ type: 'host-memory', oomKills: kills, limitMiB: memoryLimitMiB(await read(join(cgroup, path, 'memory.max')) ?? '') });
  }

  const ready = count().then(kills => {
    if (kills === undefined || stopped) return false;
    seen = kills;
    // A failing notify loses that notice; it never stops the service or the watch.
    timer = setInterval(() => void check().catch(() => undefined), intervalMs);
    timer.unref();
    return true;
  });

  /** Reads never overlap, so one growth notifies once. */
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
