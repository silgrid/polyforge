import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HostResources } from '@polyforge/shared';
import { savedRegistry } from './harnesses.ts';
import { readHostResources } from './host-resources.ts';
import { HttpError, record } from './http.ts';
import type { Data } from './http.ts';
import { nativeLinuxHealth } from './native-health.ts';
import type { NativeLinuxHealthOptions, NativeServices, TailscaleHealth } from './native-health.ts';
import { readImageChannel, hostRoute } from './supervisor.ts';
import { readMirrorChoice, ubuntuArchive } from './system-packages.ts';
import { messageOf, networkReason, reapRecorded, redactedTail, runLong, seconds, urlCredentials } from './tool-install.ts';
import type { HarnessNodeView } from './harnesses.ts';

// Run doctor's synchronous filesystem walks off the page server. Native checks do not run prunes or try a container network.
// Only the signed-in host page can reach this route; POST also requires its Origin. Step agents lack the login cookie.

export const hostHealthRoute = '/api/host/health';
const pidFileName = 'host-health.pid';
const statuses = new Set(['pass', 'fail', 'warn', 'skip']);
const maxChecks = 500;
const maxDetail = 20_000;

export type HealthTimeouts = { doctorMs: number; originMs: number };
const defaultTimeouts: HealthTimeouts = { doctorMs: 3 * 60_000, originMs: 5_000 };

export type DoctorItem = { subject?: string; name: string; status: 'pass' | 'fail' | 'warn'; detail?: string; hint?: string };
export type DoctorRow = { name: string; status: 'pass' | 'fail' | 'warn' | 'skip'; detail: string; cell?: string; items?: DoctorItem[] };
export type DoctorHarness = { found: boolean; version?: string; min_version?: string; version_error?: string };
export type HealthReport = { ok: boolean; checks: DoctorRow[]; harnesses?: Record<string, DoctorHarness> };
export type OriginId = 'ubuntu' | 'npm' | 'github' | 'channel';
export type HealthOrigin = { id: OriginId; host: string; ok: boolean; message?: string };
export type PruneTarget = 'scratch' | 'capsules' | 'rebuildables';
const pruneTargets = new Set<string>(['scratch', 'capsules', 'rebuildables']);
/** The state volume's filesystem: the mount point holding the state directory and its sizes (host-resources.ts HostDisk). */
type DiskUsage = { totalBytes: number; usedBytes: number; availableBytes: number };
export type HealthDisk = DiskUsage & { path: string };
const diskUsage = ({ totalBytes, usedBytes, availableBytes }: DiskUsage): DiskUsage => ({ totalBytes, usedBytes, availableBytes });
/** The container network's one try (container-network.ts): the row's status, its sentence, a command to copy, the engine's words. */
export type ContainerNetworkView = { status: 'pass' | 'warn' | 'fail'; summary: string; command?: string; detail?: string };
export type HealthRunView = {
  id: string; state: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: string; elapsedMs: number;
  /** 清理: the doctor prune this check ran. */
  prune?: PruneTarget;
  doctor?: HealthReport; origins?: HealthOrigin[]; disk?: DiskUsage & { path?: string }; containerNetwork?: ContainerNetworkView;
  native?: true; services?: NativeServices; tailscale?: TailscaleHealth; installDisk?: DiskUsage;
  /** The station process's umask, four octal digits ("0022"). */
  umask?: string;
  /** The harnesses' Node (harnesses.ts nodeView): PATH's node and npm, what the installed harnesses ask for. */
  harnessNode?: HarnessNodeView;
  error?: string; detail?: string;
};

type Run = Omit<HealthRunView, 'elapsedMs'> & { started: number; ended?: number; abort: AbortController; done: Promise<void> };

const text = (value: unknown, max = maxDetail) => typeof value === 'string' ? value.slice(0, max) : undefined;

/** One harness of doctor's `cells.<cell>.harnesses`, the fields the page reads. */
function harnessOf(value: unknown): DoctorHarness | undefined {
  const doc = record(value);
  if (!doc || typeof doc.found !== 'boolean') return;
  const optional = (key: string) => typeof doc[key] === 'string' && doc[key] ? { [key]: text(doc[key], 200) } : {};
  return { found: doc.found, ...optional('version'), ...optional('min_version'), ...optional('version_error') };
}

const itemStatuses = new Set(['pass', 'fail', 'warn']);
const maxItems = 200;

/** A row's items (report.ts DoctorCheckItem), field by field; an entry that is not one is left out. */
function itemsOf(value: unknown): DoctorItem[] | undefined {
  if (!Array.isArray(value)) return;
  const items = value.slice(0, maxItems).flatMap((entry): DoctorItem[] => {
    const item = record(entry);
    if (!item || typeof item.name !== 'string' || !item.name || typeof item.status !== 'string' || !itemStatuses.has(item.status)) return [];
    const optional = (key: 'subject' | 'detail' | 'hint') => typeof item[key] === 'string' && item[key] ? { [key]: text(item[key], 2000) } : {};
    return [{ ...optional('subject'), name: item.name.slice(0, 200), status: item.status as DoctorItem['status'], ...optional('detail'),
      ...optional('hint') }];
  });
  return items.length ? items : undefined;
}

/** doctor's --json document (report.ts DoctorReport), field by field; undefined when it is not one. */
export function healthReportOf(value: unknown): HealthReport | undefined {
  const doc = record(value);
  if (!doc || typeof doc.ok !== 'boolean' || !Array.isArray(doc.checks)) return;
  const checks: DoctorRow[] = [];
  for (const item of doc.checks.slice(0, maxChecks)) {
    const row = record(item);
    if (!row || typeof row.name !== 'string' || !row.name || typeof row.status !== 'string' || !statuses.has(row.status) ||
        typeof row.detail !== 'string') return;
    const items = itemsOf(row.items);
    checks.push({ name: row.name.slice(0, 200), status: row.status as DoctorRow['status'], detail: row.detail.slice(0, maxDetail),
      ...(typeof row.cell === 'string' && row.cell ? { cell: row.cell.slice(0, 200) } : {}), ...(items ? { items } : {}) });
  }
  // The harnesses are the host's: the default Cell's facts, else the first Cell's that has them.
  const cells = record(doc.cells);
  const facts = cells && (record(record(cells.default)?.harnesses) ??
    Object.values(cells).map(cell => record(record(cell)?.harnesses)).find(Boolean));
  const harnesses = facts ? Object.fromEntries(Object.entries(facts).flatMap(([name, value]) => {
    const harness = harnessOf(value);
    return harness && /^[a-z][a-z0-9-]{0,31}$/.test(name) ? [[name, harness]] : [];
  })) : undefined;
  return { ok: doc.ok, checks, ...(harnesses && Object.keys(harnesses).length ? { harnesses } : {}) };
}

/** The origins this host downloads from: Ubuntu (per 下载源 and the architecture), npm (Harness), GitHub, the channel. */
export function hostOrigins(state: string, arch = process.arch, platform = process.platform, native = false): { id: OriginId; url: string }[] {
  const out: { id: OriginId; url: string }[] = [];
  const deb = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined;
  if (!native && platform === 'linux' && deb) out.push({ id: 'ubuntu', url: `${ubuntuArchive(deb, readMirrorChoice(state))}/` });
  out.push({ id: 'npm', url: savedRegistry(state) }, { id: 'github', url: 'https://github.com/' });
  if (native) return out;
  const channel = readImageChannel();
  const origin = channel?.format === 'current' ? channel.origins[0] : channel?.origin;
  if (origin) out.push({ id: 'channel', url: `${origin}/` });
  return out;
}

export type HostHealthOptions = {
  /** The station's state directory: the running doctor's pid file, 下载源 and the npm registry. */
  state: string;
  /** The Bundle's pf (config.pf). */
  pf: string;
  /** The station pf's environment (station-pf.ts pfEnv). */
  env: NodeJS.ProcessEnv;
  nativeLinux?: NativeLinuxHealthOptions;
  request?: typeof fetch;
  origins?: () => { id: OriginId; url: string }[];
  /** The container network's one try; undefined when no engine runs (station.ts: container-network.ts). */
  containerNetwork?: (signal: AbortSignal) => Promise<ContainerNetworkView | undefined>;
  /** The host's resources (host-resources.ts, the one reader); tests give a fixture. */
  resources?: () => Promise<HostResources>;
  umask?: () => string | undefined;
  /** The harnesses' Node (station.ts: harnesses.nodeView). */
  harnessNode?: () => Promise<HarnessNodeView>;
  timeouts?: Partial<HealthTimeouts>;
};

/** This process's umask from /proc/self/status (process.umask() without an argument is deprecated); undefined when unread. */
export function processUmask(): string | undefined {
  try { return /^Umask:\s*([0-7]{4})$/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1]; } catch { return undefined; }
}

/** The disk holding `path` among a resources read's disks (its mount point or another one of the same device, the longest). */
export function diskHolding(disks: HostResources['disks'], path: string): HealthDisk | undefined {
  const holds = (mount: string) => mount === '/' || path === mount || path.startsWith(`${mount}/`);
  let best: { length: number; disk: HostResources['disks'][number]; mount: string } | undefined;
  for (const disk of disks) {
    for (const mount of [disk.mount, ...disk.also]) {
      if (holds(mount) && (!best || mount.length > best.length)) best = { length: mount.length, disk, mount };
    }
  }
  if (!best || 'unreadable' in best.disk) return;
  const { totalBytes, usedBytes, availableBytes } = best.disk;
  return { path: best.mount, totalBytes, usedBytes, availableBytes };
}

export function createHostHealth({ state, pf, env, nativeLinux, request = fetch,
  origins = () => hostOrigins(state, process.arch, process.platform, Boolean(nativeLinux)),
  containerNetwork, resources = () => readHostResources(), umask = processUmask, harnessNode, timeouts: overrides = {} }: HostHealthOptions) {
  const timeouts = { ...defaultTimeouts, ...overrides };
  const pidFile = join(state, pidFileName);
  const closing = new AbortController();
  let run: Run | undefined;
  const now = () => performance.now();

  const reaped = reapRecorded(pidFile);
  if (reaped) console.warn(`[health] 已结束上一个主机进程留下的 pf doctor（pid ${reaped}）。`);

  function runView(current: Run): HealthRunView {
    return { id: current.id, state: current.state, startedAt: current.startedAt,
      elapsedMs: Math.round((current.ended ?? now()) - current.started), ...(current.prune ? { prune: current.prune } : {}),
      ...(current.doctor ? { doctor: current.doctor } : {}), ...(current.origins ? { origins: current.origins } : {}),
      ...(current.disk ? { disk: current.disk } : {}), ...(current.containerNetwork ? { containerNetwork: current.containerNetwork } : {}),
      ...(current.native ? { native: true } : {}), ...(current.services ? { services: current.services } : {}),
      ...(current.tailscale ? { tailscale: current.tailscale } : {}), ...(current.installDisk ? { installDisk: current.installDisk } : {}),
      ...(current.umask ? { umask: current.umask } : {}), ...(current.harnessNode ? { harnessNode: current.harnessNode } : {}),
      ...(current.error ? { error: current.error } : {}), ...(current.detail ? { detail: current.detail } : {}) };
  }

  const view = (): { run?: HealthRunView } => run ? { run: runView(run) } : {};

  async function probe({ id, url }: { id: OriginId; url: string }, signal: AbortSignal): Promise<HealthOrigin> {
    const host = new URL(url).host;
    try {
      const response = await request(url, { method: 'HEAD', redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeouts.originMs)]) });
      await response.body?.cancel();
      return { id, host, ok: true };
    } catch (error) {
      signal.throwIfAborted();
      return { id, host, ok: false, message: networkReason(`连接 ${host} `, error, timeouts.originMs, host) };
    }
  }

  async function doctor(current: Run, signal: AbortSignal): Promise<void> {
    const args = ['--json', 'doctor', ...(current.prune ? [`--prune-${current.prune}`] : [])];
    const ended = await runLong(pf, args, { env, signal, timeoutMs: timeouts.doctorMs, maxOutput: 16 * 1024 * 1024,
      pidFile, pidFileError: '[health] 无法记录 pf doctor 的进程', onOutput: () => {} });
    signal.throwIfAborted();
    const detail = () => [`命令：pf ${args.join(' ')}`, `退出码：${ended.code ?? '无'}${ended.signal ? `（信号 ${ended.signal}）` : ''}` +
      `${ended.error ? `；${ended.error}` : ''}`, '--- 输出末尾 ---', redactedTail(ended.output, [urlCredentials])].join('\n');
    const fail = (error: string) => Object.assign(new Error(error), nativeLinux ? {} : { detail: detail() });
    if (ended.timedOut) throw fail(`检查超过 ${seconds(timeouts.doctorMs)}没有完成，已中止。`);
    if (ended.overflow) throw fail('检查没能完成：pf doctor 的报告过大。');
    if (ended.code !== 0 && ended.code !== 1) throw fail(`检查没能完成：pf doctor ${ended.code === null ? '没有正常退出' : `退出码 ${ended.code}`}。`);
    let parsed: unknown;
    try { parsed = JSON.parse(ended.stdout); } catch { parsed = undefined; }
    const report = healthReportOf(parsed);
    if (!report) throw fail('检查没能完成：pf doctor 没有给出可读的报告。');
    current.doctor = report;
  }

  function launch(prune?: PruneTarget): Run {
    const mask = umask();
    const current: Run = { id: randomUUID(), state: 'running', startedAt: new Date().toISOString(), started: now(),
      ...(prune ? { prune } : {}), ...(mask ? { umask: mask } : {}), ...(nativeLinux ? { native: true } : {}),
      abort: new AbortController(), done: Promise.resolve() };
    run = current;
    const signal = AbortSignal.any([current.abort.signal, closing.signal]);
    const probes = (async () => {
      let list: { id: OriginId; url: string }[] = [];
      try { list = origins(); } catch (error) { console.warn(`[health] 读不到下载源：${messageOf(error)}`); }
      current.origins = await Promise.all(list.filter(item => !nativeLinux || item.id === 'npm' || item.id === 'github').map(item => probe(item, signal)));
    })();
    const disk = resources().then(read => {
      const found = diskHolding(read.disks, state);
      if (found) current.disk = nativeLinux ? diskUsage(found) : found;
      if (nativeLinux) {
        const installed = diskHolding(read.disks, pf);
        if (installed) current.installDisk = diskUsage(installed);
      }
    }, error => console.warn(`[health] 读不到磁盘用量：${messageOf(error)}`));
    const native = (async () => {
      if (!nativeLinux) return;
      const found = await nativeLinuxHealth(state, nativeLinux.port, signal, nativeLinux.command);
      if (!signal.aborted) Object.assign(current, found);
    })();
    const network = (async () => {
      if (nativeLinux || !containerNetwork) return;
      const found = await containerNetwork(signal);
      if (found && !signal.aborted) current.containerNetwork = found;
    })().catch(error => { if (!signal.aborted) console.warn(`[health] 容器网络没能检查：${messageOf(error)}`); });
    const node = (async () => {
      if (!harnessNode) return;
      const found = await harnessNode();
      if (signal.aborted) return;
      current.harnessNode = nativeLinux ? { requirements: found.requirements,
        ...(found.node ? { node: 'node' } : {}), ...(found.npm ? { npm: 'npm' } : {}),
        ...(found.version ? { version: found.version } : {}) } : found;
    })().catch(error => { if (!signal.aborted) console.warn(`[health] 读不到 Harness 用的 Node：${messageOf(error)}`); });
    // All end before the check does: a doctor that fails still leaves the origins' answers.
    current.done = Promise.allSettled([doctor(current, signal), probes, disk, network, node, native]).then(([checked, probed, , , , nativeResult]) => {
      if (signal.aborted) {
        current.state = 'cancelled';
        return;
      }
      const failure = checked.status === 'rejected' ? checked.reason : probed.status === 'rejected' ? probed.reason
        : nativeResult.status === 'rejected' ? new Error('未能完成原生主机状态检查。') : undefined;
      if (failure === undefined) {
        current.state = 'done';
        return;
      }
      current.state = 'failed';
      current.error = failure instanceof Error ? failure.message : messageOf(failure);
      const detail = (failure as { detail?: string }).detail;
      if (detail) current.detail = detail;
    }).finally(() => { current.ended = now(); });
    return current;
  }

  async function act(input: Data, verify: () => void): Promise<{ run?: HealthRunView }> {
    const { action, target } = input;
    const shape = action === 'prune' ? !nativeLinux && Object.keys(input).length === 2 && typeof target === 'string' && pruneTargets.has(target)
      : (action === 'run' || action === 'cancel') && Object.keys(input).length === 1;
    if (!shape) throw new HttpError(400, nativeLinux ? 'Expected action run or cancel.' :
      'Expected action run, cancel or prune {target: scratch|capsules|rebuildables}.');
    if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
    verify();
    if (action === 'run') {
      if (run?.state !== 'running') launch();
      return view();
    }
    if (action === 'prune') {
      // A prune deletes: never folded into a check already running, which would not prune.
      if (run?.state === 'running') throw new HttpError(409, '正在检查，请等这次检查结束后再清理。', { code: 'busy' });
      launch(target as PruneTarget);
      return view();
    }
    if (run?.state !== 'running') throw new HttpError(409, '没有进行中的检查。', { code: 'no-run' });
    run.abort.abort();
    await run.done;
    return view();
  }

  /** GET and POST `{action}` of /api/host/health. POST is a write (station.ts admits it). */
  const handle = hostRoute(hostHealthRoute, 'health check route', 256, { get: () => view(), async post(input, verify) {
    verify();
    return [200, await act(input, verify)];
  } });

  async function close(): Promise<void> {
    closing.abort();
    run?.abort.abort();
    await run?.done;
  }

  /**
   * 重建环境 (env-rebuild.ts): starts a check — or joins the one running — and answers it once it has ended, the same run
   * the page shows.
   */
  async function checked(): Promise<HealthRunView> {
    if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
    const current = run?.state === 'running' ? run : launch();
    await current.done;
    return runView(current);
  }

  return { handle, view: async () => view(), act, checked, close, get busy() { return run?.state === 'running'; } };
}
