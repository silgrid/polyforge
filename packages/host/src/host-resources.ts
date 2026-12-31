import { access, readFile, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { hostDisksMax, hostResourceWindows, hostResourcesVersion } from '@polyforge/contract';
import type { HostDisk, HostIo, HostNetwork, HostResources, HostResourceWindow, Principal } from '@polyforge/contract';
import { inContainer, PfError } from '@polyforge/kernel';
import { selfCgroupPath } from './host-memory.ts';
import type { ResourceHistory } from './host-resource-history.ts';

const hostCgroup = '/sys/fs/cgroup';
const tickMs = 10;
const sectorBytes = 512;

type StatFs = (path: string) => Promise<{ bsize: number; blocks: number; bfree: number; bavail: number }>;

export type ResourceRoots = {
  cgroup?: string;
  proc?: string;
  sys?: string;
  root?: string;
  statfs?: StatFs;
  statfsTimeoutMs?: number;
};

export const statfsTimeoutMs = 2_000;

const read = (path: string) => readFile(path, 'utf8').catch(() => undefined);
const exists = (path: string) => access(path).then(() => true, () => false);
const twoPlaces = (value: number) => Math.round(value * 100) / 100;

function count(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d+$/.test(text)) return;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

export function cpusetCount(text: string): number | undefined {
  const list = text.trim();
  if (!list) return;
  let total = 0;
  for (const part of list.split(',')) {
    const range = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!range) return;
    const from = Number(range[1]);
    const to = range[2] === undefined ? from : Number(range[2]);
    if (to < from) return;
    total += to - from + 1;
  }
  return total;
}

async function selfCgroupDir(cgroup: string, proc: string): Promise<string | undefined> {
  const text = await read(join(proc, 'self', 'cgroup'));
  const path = text === undefined ? undefined : selfCgroupPath(text);
  return path === undefined ? undefined : join(cgroup, path);
}

function parseProcStat(text: string | undefined): { totalCores: number | null; usageMs: number | null } {
  if (text === undefined) return { totalCores: null, usageMs: null };
  let totalCores = 0;
  let usageMs: number | null = null;
  for (const line of text.split('\n')) {
    if (/^cpu\d+\s/.test(line)) {
      totalCores += 1;
      continue;
    }
    if (usageMs !== null || !/^cpu\s+/.test(line)) continue;
    const fields = line.trim().split(/\s+/);
    const user = count(fields[1]);
    const nice = count(fields[2]);
    const system = count(fields[3]);
    const irq = count(fields[6]);
    const softirq = count(fields[7]);
    if (user !== undefined && nice !== undefined && system !== undefined && irq !== undefined && softirq !== undefined) {
      usageMs = (user + nice + system + irq + softirq) * tickMs;
    }
  }
  return { totalCores: totalCores > 0 ? totalCores : null, usageMs };
}

function parseCpuQuota(text: string | undefined): number | undefined {
  const match = /^(\d+)\s+(\d+)$/.exec(text?.trim() ?? '');
  if (!match) return;
  const quota = Number(match[1]);
  const period = Number(match[2]);
  if (quota <= 0 || period <= 0) return;
  return twoPlaces(quota / period);
}

async function readCpuLimit(selfDir: string | undefined, totalCores: number | null): Promise<number | null> {
  if (selfDir === undefined || totalCores === null) return null;
  const [maxText, cpusetText] = await Promise.all([
    read(join(selfDir, 'cpu.max')),
    read(join(selfDir, 'cpuset.cpus.effective')),
  ]);
  const quota = parseCpuQuota(maxText);
  const cpuset = cpusetText === undefined ? undefined : cpusetCount(cpusetText);
  const cap = quota !== undefined && cpuset !== undefined ? Math.min(quota, cpuset) : quota ?? cpuset;
  return cap !== undefined && cap < totalCores ? cap : null;
}

function memInfoBytes(text: string, key: string): number | null {
  const match = new RegExp(`^${key}:\\s+(\\d+)\\s+kB$`, 'm').exec(text);
  const kb = count(match?.[1]);
  return kb === undefined ? null : kb * 1024;
}

function parseMemInfo(text: string | undefined) {
  if (text === undefined) {
    return { totalBytes: null, usedBytes: null, reclaimableBytes: null, freeBytes: null };
  }
  const totalBytes = memInfoBytes(text, 'MemTotal');
  const availableRaw = memInfoBytes(text, 'MemAvailable');
  const freeRaw = memInfoBytes(text, 'MemFree');
  if (totalBytes === null || availableRaw === null) {
    return { totalBytes, usedBytes: null, reclaimableBytes: null, freeBytes: null };
  }
  const available = Math.min(availableRaw, totalBytes);
  const usedBytes = totalBytes - available;
  if (freeRaw === null) {
    return { totalBytes, usedBytes, reclaimableBytes: null, freeBytes: null };
  }
  const freeBytes = Math.min(freeRaw, available);
  const reclaimableBytes = available - freeBytes;
  return { totalBytes, usedBytes, reclaimableBytes, freeBytes };
}

function parseOomKills(text: string | undefined): number | null {
  const match = /^oom_kill\s+(\d+)$/m.exec(text ?? '');
  return count(match?.[1]) ?? null;
}

async function readMemoryLimit(selfDir: string | undefined, totalBytes: number | null): Promise<number | null> {
  if (selfDir === undefined || totalBytes === null) return null;
  const text = await read(join(selfDir, 'memory.max'));
  const bytes = count(text?.trim());
  return bytes !== undefined && bytes > 0 && bytes < totalBytes ? bytes : null;
}

const sharedInterface = /^(lo|veth.*|docker\d*|br-.*|virbr.*)$/;

export function networkTotals(text: string): HostNetwork | undefined {
  let lines = 0;
  const totals: HostNetwork = { rxBytes: 0, txBytes: 0, interfaces: [] };
  for (const line of text.split('\n')) {
    const row = /^\s*([^\s:]+):\s*(.*)$/.exec(line);
    const fields = row?.[2].trim().split(/\s+/);
    const [rx, tx] = [count(fields?.[0]), count(fields?.[8])];
    if (!row || rx === undefined || tx === undefined) continue;
    lines += 1;
    if (sharedInterface.test(row[1])) continue;
    totals.rxBytes += rx;
    totals.txBytes += tx;
    totals.interfaces.push(row[1]);
  }
  return lines ? totals : undefined;
}

async function readDiskIo(proc: string, sys: string): Promise<HostIo | null> {
  const text = await read(join(proc, 'diskstats'));
  if (text === undefined) return null;
  const entries: { name: string; readBytes: number; writeBytes: number }[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    const name = fields[2];
    const readSectors = count(fields[5]);
    const writeSectors = count(fields[9]);
    if (!name || readSectors === undefined || writeSectors === undefined) continue;
    entries.push({ name, readBytes: readSectors * sectorBytes, writeBytes: writeSectors * sectorBytes });
  }
  const present = await Promise.all(entries.map(entry => exists(join(sys, 'block', entry.name, 'device'))));
  let matched = 0;
  let readBytes = 0;
  let writeBytes = 0;
  entries.forEach((entry, index) => {
    if (!present[index]) return;
    matched += 1;
    readBytes += entry.readBytes;
    writeBytes += entry.writeBytes;
  });
  return matched > 0 ? { readBytes, writeBytes } : null;
}

const unescape = (path: string) => path.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));

export function mountPoints(text: string): { device: string; point: string; fs: string }[] {
  const mounts = [];
  for (const line of text.split('\n')) {
    const [before, after] = line.split(' - ');
    const fields = before?.split(' ');
    const fs = after?.split(' ')[0];
    if (!fields || fields.length < 6 || !fs || !/^\d+:\d+$/.test(fields[2])) continue;
    mounts.push({ device: fields[2], point: unescape(fields[4]), fs });
  }
  return mounts;
}

const pseudo = new Set(['autofs', 'binfmt_misc', 'bpf', 'cgroup', 'cgroup2', 'configfs', 'debugfs', 'devpts', 'devtmpfs',
  'efivarfs', 'fusectl', 'hugetlbfs', 'mqueue', 'nsfs', 'proc', 'pstore', 'ramfs', 'rpc_pipefs', 'securityfs', 'selinuxfs',
  'sysfs', 'tmpfs', 'tracefs']);
const systemDirs = ['/proc', '/sys', '/dev', '/etc'];

// One statfs at a time per mount point: a disk that hangs holds one thread of the pool, not one more per read.
const statfsRunning = new Map<string, Promise<unknown>>();

async function sizes(mount: string, statfsOf: StatFs, timeoutMs: number) {
  if (statfsRunning.has(mount)) return undefined;
  const running = statfsOf(mount);
  statfsRunning.set(mount, running);
  void running.then(() => undefined, () => undefined).finally(() => statfsRunning.delete(mount));
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>(resolve => { timer = setTimeout(resolve, timeoutMs, undefined); timer.unref(); });
  try {
    return await Promise.race([running, late]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function disks(proc: string, statfsOf: StatFs, timeoutMs: number): Promise<HostDisk[]> {
  const byDevice = new Map<string, { mount: string; also: string[]; fs: string }>();
  for (const { device, point, fs } of mountPoints(await read(join(proc, 'self', 'mountinfo')) ?? '')) {
    if (pseudo.has(fs) || systemDirs.some(dir => point === dir || point.startsWith(`${dir}/`))) continue;
    const seen = byDevice.get(device);
    if (seen) seen.also.push(point);
    else if (byDevice.size < hostDisksMax) byDevice.set(device, { mount: point, also: [], fs });
  }
  return Promise.all([...byDevice.values()].map(async disk => {
    const found = await sizes(disk.mount, statfsOf, timeoutMs);
    if (!found) return { ...disk, unreadable: true as const };
    const { bsize, blocks, bfree, bavail } = found;
    return { ...disk, totalBytes: blocks * bsize, usedBytes: (blocks - bfree) * bsize, availableBytes: bavail * bsize };
  }));
}

export async function readHostResources({
  cgroup = hostCgroup, proc = '/proc', sys = '/sys', root = '/',
  statfs: statfsOf = statfs, statfsTimeoutMs: timeoutMs = statfsTimeoutMs,
}: ResourceRoots = {}, now = Date.now()): Promise<HostResources> {
  const [selfDir, statText, memText, vmstatText, netText, io, diskList] = await Promise.all([
    selfCgroupDir(cgroup, proc),
    read(join(proc, 'stat')),
    read(join(proc, 'meminfo')),
    read(join(proc, 'vmstat')),
    read(join(proc, 'net', 'dev')),
    readDiskIo(proc, sys),
    disks(proc, statfsOf, timeoutMs),
  ]);
  const cpuStat = parseProcStat(statText);
  const memInfo = parseMemInfo(memText);
  const [limitCores, limitBytes] = await Promise.all([
    readCpuLimit(selfDir, cpuStat.totalCores),
    readMemoryLimit(selfDir, memInfo.totalBytes),
  ]);
  return {
    version: hostResourcesVersion,
    now,
    inContainer: inContainer(root),
    cpu: { totalCores: cpuStat.totalCores, limitCores, usageMs: cpuStat.usageMs },
    memory: { ...memInfo, limitBytes, oomKills: parseOomKills(vmstatText) },
    network: netText === undefined ? null : networkTotals(netText) ?? null,
    io,
    disks: diskList,
  };
}

export type HostCounters = {
  at: number;
  usageMs: number | null;
  rxBytes: number | null;
  txBytes: number | null;
  readBytes: number | null;
  writeBytes: number | null;
};

export async function readHostCounters({ proc = '/proc', sys = '/sys' }: ResourceRoots = {}, at = Date.now()): Promise<HostCounters> {
  const [statText, netText, io] = await Promise.all([
    read(join(proc, 'stat')),
    read(join(proc, 'net', 'dev')),
    readDiskIo(proc, sys),
  ]);
  const { usageMs } = parseProcStat(statText);
  const network = netText === undefined ? undefined : networkTotals(netText);
  return {
    at,
    usageMs,
    rxBytes: network?.rxBytes ?? null,
    txBytes: network?.txBytes ?? null,
    readBytes: io?.readBytes ?? null,
    writeBytes: io?.writeBytes ?? null,
  };
}

const isWindow = (value: string | null): value is HostResourceWindow => hostResourceWindows.includes(value as HostResourceWindow);

export async function resources(_principal: Principal, { query, history, roots }: {
  query: URLSearchParams; history: ResourceHistory; roots?: ResourceRoots;
}, _signal: AbortSignal) {
  const keys = [...query.keys()];
  const window = query.get('window');
  if (keys.length && (keys.length > 1 || keys[0] !== 'window' || !isWindow(window))) {
    throw new PfError('HTTP-400', `The resources read takes only window=${hostResourceWindows.join('|')}.`);
  }
  const answer = await readHostResources(roots);
  return isWindow(window) ? { ...answer, history: history.window(window, answer.now) } : answer;
}
