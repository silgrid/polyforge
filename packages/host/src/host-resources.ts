import { type Principal } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
// What this host may use and uses now (README「主机资源」), from cgroup v2 and /proc: in a container its own, else the
// machine's. Without a limit the limit is the whole machine, marked `kernel`. Anything unreadable is null (or
// `unreadable`), never an error. Running counters only: the page makes the rates. Only the host login reaches the
// route, which no step or task agent has.
import { readFile, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { hostDisksMax, hostResourceWindows, hostResourcesVersion } from '@polyforge/contract';
import type { HostCpu, HostDisk, HostIo, HostMemory, HostNetwork, HostResources, HostResourceWindow } from '@polyforge/contract';
import type { ResourceHistory } from './host-resource-history.ts';


const hostCgroup = '/sys/fs/cgroup';

type StatFs = (path: string) => Promise<{ bsize: number; blocks: number; bfree: number; bavail: number }>;

/** Defaults: the host's own cgroup and /proc. */
export type ResourceRoots = { cgroup?: string; proc?: string; statfs?: StatFs; statfsTimeoutMs?: number };

/** A hard-mounted network disk whose server went away never answers: it is unreadable. */
export const statfsTimeoutMs = 2_000;

const read = (path: string) => readFile(path, 'utf8').catch(() => undefined);

function count(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d+$/.test(text)) return;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Lines whose value is not a count are left out. */
function keyed(text: string | undefined): Map<string, number> {
  const values = new Map<string, number>();
  for (const line of (text ?? '').split('\n')) {
    const [key, value, extra] = line.trim().split(/\s+/);
    const parsed = extra === undefined ? count(value) : undefined;
    if (key && parsed !== undefined) values.set(key, parsed);
  }
  return values;
}

/** Such as `0-3,8`; undefined for an empty or malformed list. */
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

/** Undefined without any. */
function processors(text: string | undefined): number | undefined {
  const found = text?.match(/^processor\s*:/gm)?.length;
  return found ? found : undefined;
}

const twoPlaces = (value: number) => Math.round(value * 100) / 100;

async function cpu(cgroup: string, proc: string): Promise<HostCpu> {
  const [max, cpuset, stat] = await Promise.all([read(join(cgroup, 'cpu.max')), read(join(cgroup, 'cpuset.cpus.effective')),
    read(join(cgroup, 'cpu.stat'))]);
  const counters = keyed(stat);
  const used = {
    usageUsec: counters.get('usage_usec') ?? null,
    throttledUsec: counters.get('throttled_usec') ?? null,
    throttledPeriods: counters.get('nr_throttled') ?? null,
  };
  const quota = /^(max|\d+) (\d+)$/.exec(max?.trim() ?? 'max 100000');
  const cores = cpuset === undefined ? undefined : cpusetCount(cpuset);
  if (!quota || Number(quota[2]) <= 0) return { limitCores: null, limitSource: null, ...used };
  if (quota[1] === 'max') {
    const kernel = cores ?? processors(await read(join(proc, 'cpuinfo')));
    return { limitCores: kernel ?? null, limitSource: kernel === undefined ? null : 'kernel', ...used };
  }
  const limit = Number(quota[1]) / Number(quota[2]);
  if (!(limit > 0)) return { limitCores: null, limitSource: null, ...used };
  return { limitCores: twoPlaces(Math.min(limit, cores ?? Infinity)), limitSource: 'cgroup', ...used };
}

// A kernel before 5.18 has no `kernel` line: these add up to it.
const kernelParts = ['kernel_stack', 'pagetables', 'percpu', 'sock', 'slab', 'vmalloc'];

async function memory(cgroup: string, proc: string): Promise<HostMemory> {
  const [max, current, stat, events] = await Promise.all(['memory.max', 'memory.current', 'memory.stat', 'memory.events']
    .map(name => read(join(cgroup, name))));
  const values = keyed(stat);
  const parts = kernelParts.filter(key => values.has(key));
  const kernel = values.get('kernel') ?? (parts.length ? parts.reduce((sum, key) => sum + values.get(key)!, 0) : undefined);
  let limitBytes: number | null = null;
  let limitSource: HostMemory['limitSource'] = null;
  if ((max?.trim() ?? 'max') === 'max') {
    const total = /^MemTotal:\s+(\d+) kB$/m.exec(await read(join(proc, 'meminfo')) ?? '')?.[1];
    if (total !== undefined) [limitBytes, limitSource] = [Number(total) * 1024, 'kernel'];
  } else {
    const bytes = count(max?.trim());
    if (bytes !== undefined) [limitBytes, limitSource] = [bytes, 'cgroup'];
  }
  return {
    limitBytes, limitSource, currentBytes: count(current?.trim()) ?? null,
    anonBytes: values.get('anon') ?? null, kernelBytes: kernel ?? null, fileBytes: values.get('file') ?? null,
    oomKills: keyed(events).get('oom_kill') ?? null,
  };
}

// They count bytes another interface already counts: loopback, a veth's peer and the nested engine's bridges.
const sharedInterface = /^(lo|veth.*|docker\d*|br-.*|virbr.*)$/;

/** Undefined without any interface line. */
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

function ioTotals(text: string): HostIo {
  const totals = { readBytes: 0, writeBytes: 0 };
  for (const [, key, value] of text.matchAll(/\b([rw]bytes)=(\d+)/g)) {
    if (key === 'rbytes') totals.readBytes += Number(value);
    else totals.writeBytes += Number(value);
  }
  return totals;
}

const unescape = (path: string) => path.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));

/** `device` is major:minor. */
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

// Not a disk: kernel and memory file systems, and the files Docker binds into /etc.
const pseudo = new Set(['autofs', 'binfmt_misc', 'bpf', 'cgroup', 'cgroup2', 'configfs', 'debugfs', 'devpts', 'devtmpfs',
  'efivarfs', 'fusectl', 'hugetlbfs', 'mqueue', 'nsfs', 'proc', 'pstore', 'ramfs', 'rpc_pipefs', 'securityfs', 'selinuxfs',
  'sysfs', 'tmpfs', 'tracefs']);
const systemDirs = ['/proc', '/sys', '/dev', '/etc'];

// One statfs at a time per mount point, so a disk that hangs holds one thread of the pool, never one more per read; a
// read that finds one running says unreadable at once.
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

/** Never throws. */
export async function readHostResources({ cgroup = hostCgroup, proc = '/proc', statfs: statfsOf = statfs,
  statfsTimeoutMs: timeoutMs = statfsTimeoutMs }: ResourceRoots = {}, now = Date.now()): Promise<HostResources> {
  const [cpuPart, memoryPart, net, io, diskList] = await Promise.all([cpu(cgroup, proc), memory(cgroup, proc),
    read(join(proc, 'net', 'dev')), read(join(cgroup, 'io.stat')), disks(proc, statfsOf, timeoutMs)]);
  return {
    version: hostResourcesVersion, now, cpu: cpuPart, memory: memoryPart,
    network: net === undefined ? null : networkTotals(net) ?? null,
    io: io === undefined ? null : ioTotals(io),
    disks: diskList,
  };
}

/** null where unreadable. */
export type HostCounters = { at: number; usageUsec: number | null; rxBytes: number | null; txBytes: number | null;
  readBytes: number | null; writeBytes: number | null };

/** The sampler's read every 5 s: no limits, no statfs. Never throws. */
export async function readHostCounters({ cgroup = hostCgroup, proc = '/proc' }: ResourceRoots = {}, at = Date.now()): Promise<HostCounters> {
  const [stat, net, io] = await Promise.all([read(join(cgroup, 'cpu.stat')), read(join(proc, 'net', 'dev')), read(join(cgroup, 'io.stat'))]);
  const network = net === undefined ? undefined : networkTotals(net);
  const disk = io === undefined ? undefined : ioTotals(io);
  return { at, usageUsec: keyed(stat).get('usage_usec') ?? null, rxBytes: network?.rxBytes ?? null, txBytes: network?.txBytes ?? null,
    readBytes: disk?.readBytes ?? null, writeBytes: disk?.writeBytes ?? null };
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
