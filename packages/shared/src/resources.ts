// The host's resources as the 调试 panel's 主机资源 card reads them (polyforge#315 MONITOR): what the host service's
// host-resources.ts answers to GET /api/workstation/resources and the page's renderer/debug/ reads. What the host
// container may use (its cgroup v2 limits) and what it uses now, as limits and running counters: the page turns two
// reads into rates. Both sides build it field by field (the host from its readers, the page in parseHostResources), so a
// field an object gains later never rides along. Never a configuration value, an address or a login token; the paths
// are the container's own mount points. With `?window=` the answer also carries the curves' history from the host's own
// sampler (memory only, from the host service's start).

export const hostResourcesVersion = 1;
/** The disks a read lists at most, one per device (the others are left out). */
export const hostDisksMax = 12;

/**
 * Where a limit came from: `cgroup`, the container's own limit (`cpu.max`, `memory.max`); `kernel`, the container has
 * none (`max`), so the limit is what its kernel has — the virtual machine's on a Mac, the server's on Linux.
 */
export type HostLimitSource = 'cgroup' | 'kernel';

export type HostCpu = {
  /** Cores the container may use (a quota of 1.5 cores is 1.5); null when unreadable. */
  limitCores: number | null;
  limitSource: HostLimitSource | null;
  /** Running counters since the cgroup was made (`cpu.stat`); null when unreadable. */
  usageUsec: number | null;
  throttledUsec: number | null;
  throttledPeriods: number | null;
};

export type HostMemory = {
  /** Bytes the container may use; null when unreadable. */
  limitBytes: number | null;
  limitSource: HostLimitSource | null;
  /** `memory.current`; null when unreadable. */
  currentBytes: number | null;
  /** From `memory.stat`: anonymous and kernel memory (used) and page cache (file); null when unreadable. */
  anonBytes: number | null;
  kernelBytes: number | null;
  fileBytes: number | null;
  /** `memory.events` oom_kill; null when unreadable. */
  oomKills: number | null;
};

/** The container's own network interfaces (loopback and bridges left out), summed running counters. */
export type HostNetwork = { rxBytes: number; txBytes: number; interfaces: string[] };

/** The container's block reads and writes (`io.stat`, every device summed), running counters. */
export type HostIo = { readBytes: number; writeBytes: number };

/** One device the container sees, at its first mount point (`also`: its other mount points); sizes from statfs. */
export type HostDisk =
  | { mount: string; also: string[]; fs: string; totalBytes: number; usedBytes: number; availableBytes: number }
  | { mount: string; also: string[]; fs: string; unreadable: true };

/** The history windows a read may ask for (`?window=`), the page's time choices. */
export const hostResourceWindows = ['5m', '10m', '15m', '1h', '6h', '24h'] as const;
export type HostResourceWindow = typeof hostResourceWindows[number];
export const hostResourceWindowMs: Record<HostResourceWindow, number> = {
  '5m': 5 * 60_000, '10m': 10 * 60_000, '15m': 15 * 60_000, '1h': 3_600_000, '6h': 6 * 3_600_000, '24h': 24 * 3_600_000,
};
/** The host samples every 5 s and keeps the last hour of those, and 24 hours of 1-minute averages. */
export const hostSampleMs = 5_000;
export const hostFineSamples = 720;
export const hostMinuteMs = 60_000;
export const hostMinuteSamples = 1440;

/**
 * One point of the curves: what was used per second over the `seconds` before `at` (the host's clock, ms since the
 * epoch); null where a counter is unknown or went back.
 */
export type HostResourcePoint = { at: number; seconds: number; cpuCores: number | null; rxPerSec: number | null;
  txPerSec: number | null; readPerSec: number | null; writePerSec: number | null };

/**
 * The points of the window asked for (`span`), oldest first: 1-minute averages older than the last hour, 5 s points within it. `since`: when the
 * sampler started (the host service's start); nothing before it is known.
 */
export type HostResourceHistory = { span: HostResourceWindow; since: number; points: HostResourcePoint[] };

export type HostResources = {
  version: typeof hostResourcesVersion;
  /** The host's clock when it read (ms since the epoch). */
  now: number;
  cpu: HostCpu;
  memory: HostMemory;
  /** null: /proc/net/dev unreadable. */
  network: HostNetwork | null;
  /** null: no cgroup v2 io.stat. */
  io: HostIo | null;
  disks: HostDisk[];
  /** Only with `?window=`. */
  history?: HostResourceHistory;
};
