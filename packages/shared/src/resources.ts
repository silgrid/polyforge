// The host's resources as the 调试 panel's 主机资源 card reads them (polyforge#315 MONITOR): what the host service's
// host-resources.ts answers to GET /api/workstation/resources and the page's renderer/debug/ reads. What the host
// container may use (its cgroup v2 limits) and what it uses now, as limits and running counters: the page turns two
// reads into rates. Both sides build it field by field (the host from its readers, the page in parseHostResources), so a
// field an object gains later never rides along. Never a configuration value, an address or a login token; the paths
// are the container's own mount points.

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
};
