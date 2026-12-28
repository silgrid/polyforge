export const hostResourcesVersion = 1;
export const hostDisksMax = 12;

export type HostLimitSource = 'cgroup' | 'kernel';

export type HostCpu = {
  limitCores: number | null;
  limitSource: HostLimitSource | null;
  usageUsec: number | null;
  throttledUsec: number | null;
  throttledPeriods: number | null;
};

export type HostMemory = {
  limitBytes: number | null;
  limitSource: HostLimitSource | null;
  currentBytes: number | null;
  anonBytes: number | null;
  kernelBytes: number | null;
  fileBytes: number | null;
  oomKills: number | null;
};

export type HostNetwork = { rxBytes: number; txBytes: number; interfaces: string[] };

export type HostIo = { readBytes: number; writeBytes: number };

export type HostDisk =
  | { mount: string; also: string[]; fs: string; totalBytes: number; usedBytes: number; availableBytes: number }
  | { mount: string; also: string[]; fs: string; unreadable: true };

export const hostResourceWindows = ['5m', '10m', '15m', '1h', '6h', '24h'] as const;
export type HostResourceWindow = typeof hostResourceWindows[number];
export const hostResourceWindowMs: Record<HostResourceWindow, number> = {
  '5m': 5 * 60_000, '10m': 10 * 60_000, '15m': 15 * 60_000, '1h': 3_600_000, '6h': 6 * 3_600_000, '24h': 24 * 3_600_000,
};
export const hostSampleMs = 5_000;
export const hostFineSamples = 720;
export const hostMinuteMs = 60_000;
export const hostMinuteSamples = 1440;

export type HostResourcePoint = { at: number; seconds: number; cpuCores: number | null; rxPerSec: number | null;
  txPerSec: number | null; readPerSec: number | null; writePerSec: number | null };

export type HostResourceHistory = { span: HostResourceWindow; since: number; points: HostResourcePoint[] };

export type HostResources = {
  version: typeof hostResourcesVersion;
  now: number;
  cpu: HostCpu;
  memory: HostMemory;
  network: HostNetwork | null;
  io: HostIo | null;
  disks: HostDisk[];
  history?: HostResourceHistory;
};
