import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type HostMemoryFrame = { type: 'host-memory'; oomKills: number; limitMiB: number | null };

export const hostCgroup = '/sys/fs/cgroup';
export const hostMemoryIntervalMs = 10_000;

export function oomKillCount(text: string): number | undefined {
  const count = /^oom_kill (\d+)$/m.exec(text)?.[1];
  return count === undefined ? undefined : Number(count);
}

export function memoryLimitMiB(text: string): number | null {
  const bytes = /^(\d+)\n?$/.exec(text)?.[1];
  return bytes === undefined ? null : Math.floor(Number(bytes) / 1024 / 1024);
}

export function selfCgroupPath(text: string): string | undefined {
  const row = text.split('\n').find(line => line.startsWith('0::'));
  return row === undefined ? undefined : row.slice(3);
}

const read = (path: string) => readFile(path, 'utf8').catch(() => undefined);

export function watchHostMemory(notify: (frame: HostMemoryFrame) => void,
  { cgroup = hostCgroup, proc = '/proc', intervalMs = hostMemoryIntervalMs }: { cgroup?: string; proc?: string; intervalMs?: number } = {}) {
  let seen: number | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let checking = Promise.resolve();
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
    timer = setInterval(() => void check().catch(() => undefined), intervalMs);
    timer.unref();
    return true;
  });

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
