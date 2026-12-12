// The host's resources (README「主机资源」; shape in @polyforge/contract resources.ts): what this
// host's container may use and uses now, for the 调试 panel's 主机资源 card. cgroup v2 (`cpu.max`, `cpu.stat`,
// `cpuset.cpus.effective`, `memory.*`, `io.stat`) under Docker's private cgroup namespace, the container's own network
// namespace (`/proc/net/dev`), its mount table (`/proc/self/mountinfo`) and statfs of each mount point. Without a limit
// on the container (`max`: a Mac's host in Kiri) the limit is the kernel's — the virtual machine's on a Mac, the
// server's on Linux — marked `kernel`. Read-only and stateless: each read is a dozen small files and one statfs per
// disk; anything unreadable is null (or `unreadable`), never an error. Running counters only: the page makes the rates;
// the curves' history comes from the sampler (host-resource-history.ts), which reads the counters through readHostCounters.
// The module is the one place the host reads these (another reader reuses readHostResources). Reach: the route takes
// the host login only, so a step or task agent's process, which has none, cannot reach it (401).
import { readFile, statfs } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { hostDisksMax, hostResourceWindows, hostResourcesVersion } from '../../contract/src/index.ts';
import type { HostCpu, HostDisk, HostIo, HostMemory, HostNetwork, HostResources, HostResourceWindow } from '../../contract/src/index.ts';
import type { ResourceHistory } from './host-resource-history.ts';
import { hostCgroup, oomKillCount } from '../../../apps/workstation/service/host-memory.ts';
import { HttpError, json } from '../../../apps/workstation/service/http.ts';

export const resourcesPath = '/api/workstation/resources';

type StatFs = (path: string) => Promise<{ bsize: number; blocks: number; bfree: number; bavail: number }>;

/**
 * Where the reads look: the container's cgroup and /proc, and the statfs with its time limit (tests point them at
 * fixtures and a statfs of their own).
 */
export type ResourceRoots = { cgroup?: string; proc?: string; statfs?: StatFs; statfsTimeoutMs?: number };

/** A statfs that has not answered by then (a hard-mounted network disk whose server went away) is unreadable. */
export const statfsTimeoutMs = 2_000;

const read = (path: string) => readFile(path, 'utf8').catch(() => undefined);

function count(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d+$/.test(text)) return;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** A flat-keyed cgroup file (`cpu.stat`, `memory.stat`): each `key value` line whose value is a count. */
function keyed(text: string | undefined): Map<string, number> {
  const values = new Map<string, number>();
  for (const line of (text ?? '').split('\n')) {
    const [key, value, extra] = line.trim().split(/\s+/);
    const parsed = extra === undefined ? count(value) : undefined;
    if (key && parsed !== undefined) values.set(key, parsed);
  }
  return values;
}

/** The CPUs a cpuset list names (`0-3,8`); undefined for an empty or malformed list. */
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

/** The kernel's processors (`/proc/cpuinfo`); undefined without any. */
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
  const quota = /^(max|\d+) (\d+)$/.exec(max?.trim() ?? '');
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

// What memory.stat counts as kernel memory on a kernel without its `kernel` line (before 5.18).
const kernelParts = ['kernel_stack', 'pagetables', 'percpu', 'sock', 'slab', 'vmalloc'];

async function memory(cgroup: string, proc: string): Promise<HostMemory> {
  const [max, current, stat, events] = await Promise.all(['memory.max', 'memory.current', 'memory.stat', 'memory.events']
    .map(name => read(join(cgroup, name))));
  const values = keyed(stat);
  const parts = kernelParts.filter(key => values.has(key));
  const kernel = values.get('kernel') ?? (parts.length ? parts.reduce((sum, key) => sum + values.get(key)!, 0) : undefined);
  let limitBytes: number | null = null;
  let limitSource: HostMemory['limitSource'] = null;
  if (max?.trim() === 'max') {
    const total = /^MemTotal:\s+(\d+) kB$/m.exec(await read(join(proc, 'meminfo')) ?? '')?.[1];
    if (total !== undefined) [limitBytes, limitSource] = [Number(total) * 1024, 'kernel'];
  } else {
    const bytes = count(max?.trim());
    if (bytes !== undefined) [limitBytes, limitSource] = [bytes, 'cgroup'];
  }
  return {
    limitBytes, limitSource, currentBytes: count(current?.trim()) ?? null,
    anonBytes: values.get('anon') ?? null, kernelBytes: kernel ?? null, fileBytes: values.get('file') ?? null,
    oomKills: events === undefined ? null : oomKillCount(events) ?? null,
  };
}

// Interfaces that count bytes another one already counts: loopback, a veth's peer and the nested engine's bridges.
const sharedInterface = /^(lo|veth.*|docker\d*|br-.*|virbr.*)$/;

/** The container's own interfaces' summed byte counters (`/proc/net/dev`); undefined without any interface line. */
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

/** Every device's `rbytes` and `wbytes` of an `io.stat`, summed (an empty one is zero). */
function ioTotals(text: string): HostIo {
  const totals = { readBytes: 0, writeBytes: 0 };
  for (const [, key, value] of text.matchAll(/\b([rw]bytes)=(\d+)/g)) {
    if (key === 'rbytes') totals.readBytes += Number(value);
    else totals.writeBytes += Number(value);
  }
  return totals;
}

const unescape = (path: string) => path.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));

/** `/proc/self/mountinfo`'s mounts in its order: device (major:minor), mount point and file system type. */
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

// Not a disk: kernel and memory file systems, and the files Docker binds into /etc (hosts, resolv.conf, hostname).
const pseudo = new Set(['autofs', 'binfmt_misc', 'bpf', 'cgroup', 'cgroup2', 'configfs', 'debugfs', 'devpts', 'devtmpfs',
  'efivarfs', 'fusectl', 'hugetlbfs', 'mqueue', 'nsfs', 'proc', 'pstore', 'ramfs', 'rpc_pipefs', 'securityfs', 'selinuxfs',
  'sysfs', 'tmpfs', 'tracefs']);
const systemDirs = ['/proc', '/sys', '/dev', '/etc'];

// The statfs still running, by mount point: one at a time each, so a disk that hangs holds one thread of the pool, never
// one more per read. A read that finds one running says unreadable at once; the entry goes when that statfs settles.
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

/** One read of the host's resources; never throws. */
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

/** The running counters the curves are made of, read at `at`; null where unreadable. */
export type HostCounters = { at: number; usageUsec: number | null; rxBytes: number | null; txBytes: number | null;
  readBytes: number | null; writeBytes: number | null };

/** Only the curves' counters (no limits, no statfs): the sampler's read every 5 s; never throws. */
export async function readHostCounters({ cgroup = hostCgroup, proc = '/proc' }: ResourceRoots = {}, at = Date.now()): Promise<HostCounters> {
  const [stat, net, io] = await Promise.all([read(join(cgroup, 'cpu.stat')), read(join(proc, 'net', 'dev')), read(join(cgroup, 'io.stat'))]);
  const network = net === undefined ? undefined : networkTotals(net);
  const disk = io === undefined ? undefined : ioTotals(io);
  return { at, usageUsec: keyed(stat).get('usage_usec') ?? null, rxBytes: network?.rxBytes ?? null, txBytes: network?.txBytes ?? null,
    readBytes: disk?.readBytes ?? null, writeBytes: disk?.writeBytes ?? null };
}

const isWindow = (value: string | null): value is HostResourceWindow => hostResourceWindows.includes(value as HostResourceWindow);

/**
 * GET resourcesPath for a signed-in `token` (station.ts checked the login and the origin): only GET; the one query is
 * `window`, which adds that window of `history`; `authorize` refuses a login that ended or a host that is closing. A
 * read: no write admission, so a maintenance lease does not hold it back.
 */
export async function handleResources(req: IncomingMessage, res: ServerResponse, url: URL, token: string,
  authorize: (token: string) => void, history: ResourceHistory, roots?: ResourceRoots): Promise<void> {
  if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
  const keys = [...url.searchParams.keys()];
  const window = url.searchParams.get('window');
  if (keys.length && (keys.length > 1 || keys[0] !== 'window' || !isWindow(window))) {
    throw new HttpError(400, `The resources read takes only window=${hostResourceWindows.join('|')}.`);
  }
  authorize(token);
  const answer = await readHostResources(roots);
  json(res, 200, isWindow(window) ? { ...answer, history: history.window(window, answer.now) } : answer);
}
