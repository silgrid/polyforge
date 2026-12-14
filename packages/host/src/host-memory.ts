import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The event stream's host-wide frame after an OOM kill (README「Event stream」); `limitMiB` is null without a limit. */
export type HostMemoryFrame = { type: 'host-memory'; oomKills: number; limitMiB: number | null };

/** Where the cgroup files live: under Docker's default private cgroup namespace on cgroup v2, the container's own. */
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

/**
 * The cgroup v2 path of this service, from its `0::<path>` line of `/proc/self/cgroup` — `'/'` the root itself (a
 * container under Docker's private namespace). Undefined without a `0::` line: cgroup v1, or no /proc at all (macOS)
 * — the environment reads as clearly unsupported, never as zero kills.
 */
export function selfCgroupPath(text: string): string | undefined {
  const row = text.split('\n').find(line => line.startsWith('0::'));
  return row === undefined ? undefined : row.slice(3);
}

const read = (path: string) => readFile(path, 'utf8').catch(() => undefined);

/**
 * Watches this service's own cgroup for OOM kills: the first read is the baseline, and each later read that finds the
 * `oom_kill` count grown calls `notify` once with the new count. The cgroup it watches is the one `/proc/self/cgroup`
 * names under `cgroup` — the service itself, both in a container and behind systemd — not the host's root cgroup,
 * which a native service shares with everything else. Where that path cannot be read (cgroup v1, macOS), or its
 * `memory.events` has no `oom_kill`, it reads nothing more and never notifies. `ready` tells whether it watches.
 */
export function watchHostMemory(notify: (frame: HostMemoryFrame) => void,
  { cgroup = hostCgroup, proc = '/proc', intervalMs = hostMemoryIntervalMs }: { cgroup?: string; proc?: string; intervalMs?: number } = {}) {
  let seen: number | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let checking = Promise.resolve();
  // The service's own cgroup path, resolved before the first count and kept: the reads never overlap it changing.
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
