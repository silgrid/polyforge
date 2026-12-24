import { object as record, type Principal } from '@polyforge/contract';
import { PfError, GoRawJSON } from '@polyforge/kernel';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HostResources } from '@polyforge/contract';
import { readHostResources } from './host-resources.ts';
import { nativeLinuxHealth } from './native-health.ts';
import type { NativeLinuxHealthOptions, NativeServices, NativeTailscaleOptions } from './native-health.ts';
import type { TailscaleHealth } from './tailscale-node.ts';
import { nativeTailscaleHealth } from './native-health.ts';
import { messageOf, runFile } from '@polyforge/kernel';
import { networkReason, reapRecorded, redactedTail, runLong, seconds, urlCredentials } from './tool-install.ts';

// Run doctor's synchronous filesystem walks off the page server. Native checks do not run prunes.
// Only the signed-in host page can reach this route; POST also requires its Origin. Step agents lack the login cookie.

const pidFileName = 'host-health.pid';

export type HealthTimeouts = { doctorMs: number; originMs: number };
const defaultTimeouts: HealthTimeouts = { doctorMs: 3 * 60_000, originMs: 5_000 };

export type DoctorItem = { subject?: string; name: string; status: 'pass' | 'fail' | 'warn'; detail?: string; hint?: string };
export type DoctorRow = { name: string; status: 'pass' | 'fail' | 'warn' | 'skip'; detail: string; cell?: string; items?: DoctorItem[] };
export type DoctorHarness = { found: boolean; version?: string; min_version?: string; version_error?: string };
export type HealthReport = { ok: boolean; checks: DoctorRow[]; harnesses?: Record<string, DoctorHarness> };export type OriginId = 'npm' | 'github';
export type HealthOrigin = { id: OriginId; host: string; ok: boolean; message?: string };
export type PruneTarget = 'scratch' | 'capsules' | 'rebuildables';
const pruneTargets = new Set<string>(['scratch', 'capsules', 'rebuildables']);
/** The state volume's filesystem: the mount point holding the state directory and its sizes (host-resources.ts HostDisk). */
export type HealthDisk = { path: string; totalBytes: number; usedBytes: number; availableBytes: number };
export type HealthRunView = {
  id: string; state: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: string; elapsedMs: number;
  /** 清理: the doctor prune this check ran. */
  prune?: PruneTarget;
  doctor?: HealthReport; origins?: HealthOrigin[]; disk?: HealthDisk;
  native?: true; services?: NativeServices; tailscale?: TailscaleHealth; installDisk?: HealthDisk;
  /** The host's own certificate's remaining days (<state>/host/tls/server.crt), read fresh each check; absent when it cannot be read. */
  certExpiry?: number;
  /** The station process's umask, four octal digits ("0022"). */
  umask?: string;
  /** A Mac without the Xcode command line tools, where /usr/bin/git is a stub that fails; absent otherwise. */
  xcodeToolsMissing?: true;
  /** The harnesses' Node (harnesses.ts nodeView): PATH's node and npm, what the installed harnesses ask for. */
  harnessNode?: unknown;
  /** The bundled skills this station did not link (session-skills.ts SkillProblem); absent when every link is in place. */
  skills?: unknown[];
  error?: string; detail?: string;
};

type Run = Omit<HealthRunView, 'elapsedMs'> & { started: number; ended?: number; abort: AbortController; done: Promise<void> };

/** doctor's --json report (report.ts DoctorReport): the parsed document as the Bundle wrote it — no field of the
 * host's own output is re-checked — with the harnesses picked from its cells to the top level; undefined when the
 * bytes are not a report at all. */
export function healthReportOf(value: unknown): HealthReport | undefined {
  const doc = record(value);
  if (!doc || typeof doc.ok !== 'boolean' || !Array.isArray(doc.checks)) return;
  // The harnesses are the host's: the default Cell's facts, else the first Cell's that has them.
  const cells = record(doc.cells);
  const facts = cells && (record(record(cells.default)?.harnesses) ??
    Object.values(cells).map(cell => record(record(cell)?.harnesses)).find(Boolean));
  return { ok: doc.ok, checks: doc.checks as DoctorRow[], ...(facts ? { harnesses: facts as Record<string, DoctorHarness> } : {}) };
}

export type HostHealthOptions = {
  /** The station's state directory: the running doctor's pid file and the npm registry. */
  state: string;
  /** The Bundle's pf (config.pf). */
  pf: string;
  /** The station pf's environment (assemble.ts pfEnv). */
  env: NodeJS.ProcessEnv;
  nativeLinux?: NativeLinuxHealthOptions;
  /** The Mac host's own node: probed (and reported) only while host.json's switch is on. */
  nativeTailscale?: NativeTailscaleOptions;
  /** The host's own certificate's remaining days (station.ts reads validTo); a host with none or an unreadable one reports nothing. */
  certExpiry?: () => number | undefined;
  request?: typeof fetch;
  origins: () => Promise<{ id: OriginId; url: string }[]>;
  /** The host's resources (host-resources.ts, the one reader); tests give a fixture. */
  resources?: () => Promise<HostResources>;
  resourceRoots?: { cgroup: string; proc: string };
  umask?: () => string | undefined;
  /** Asks a Mac where its command line tools are: the exit code, null when it did not run. */
  xcodeSelect?: () => Promise<number | null>;
  /** The harnesses' Node (station.ts: harnesses.nodeView). */
  harnessNode?: () => Promise<unknown>;
  /** What the start's skill links left out (station.ts: skillProblems). */
  skills?: () => Promise<unknown[]>;
  timeouts?: Partial<HealthTimeouts>;
};

/** This process's umask from /proc/self/status (process.umask() without an argument is deprecated); undefined when unread. */
export function processUmask(): string | undefined {
  try { return /^Umask:\s*([0-7]{4})$/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1]; } catch { return undefined; }
}

/** `xcode-select -p`: it exits 2 when no command line tools are installed. */
const askXcodeSelect = async () => (await runFile('/usr/bin/xcode-select', ['-p'], { timeoutMs: 10_000, env: {} })).code;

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

export function createHostHealth({ state, pf, env, nativeLinux, nativeTailscale, certExpiry, request = fetch, origins, resourceRoots, resources = () => readHostResources(resourceRoots), umask = processUmask, xcodeSelect = askXcodeSelect, harnessNode, skills, timeouts: overrides = {} }: HostHealthOptions) {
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
      ...(current.disk ? { disk: current.disk } : {}),
      ...(current.native ? { native: true } : {}), ...(current.services ? { services: current.services } : {}),
      ...(current.tailscale ? { tailscale: current.tailscale } : {}), ...(current.installDisk ? { installDisk: current.installDisk } : {}),
      ...(current.certExpiry !== undefined ? { certExpiry: current.certExpiry } : {}),
      ...(current.umask ? { umask: current.umask } : {}), ...(current.xcodeToolsMissing ? { xcodeToolsMissing: true } : {}),
      ...(current.harnessNode ? { harnessNode: current.harnessNode } : {}),
      ...(current.skills ? { skills: current.skills } : {}),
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
    const fail = (error: string) => Object.assign(new Error(error), { detail: detail() });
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
    const expiry = certExpiry?.();
    const current: Run = { id: randomUUID(), state: 'running', startedAt: new Date().toISOString(), started: now(),
      ...(prune ? { prune } : {}), ...(mask ? { umask: mask } : {}), ...(nativeLinux ? { native: true } : {}),
      ...(expiry !== undefined ? { certExpiry: expiry } : {}),
      abort: new AbortController(), done: Promise.resolve() };
    run = current;
    const signal = AbortSignal.any([current.abort.signal, closing.signal]);
    const probes = (async () => {
      let list: { id: OriginId; url: string }[] = [];
      try { list = await origins(); } catch (error) { console.warn(`[health] 读不到下载源：${messageOf(error)}`); }
      current.origins = await Promise.all(list.map(item => probe(item, signal)));
    })();
    const disk = resources().then(read => {
      const found = diskHolding(read.disks, state);
      if (found) current.disk = found;
      if (nativeLinux) {
        const installed = diskHolding(read.disks, pf);
        if (installed) current.installDisk = installed;
      }
    }, error => console.warn(`[health] 读不到磁盘用量：${messageOf(error)}`));
    const native = (async () => {
      if (!nativeLinux) return;
      const found = await nativeLinuxHealth(state, nativeLinux.port, nativeLinux.installRoot, signal, nativeLinux.command);
      if (!signal.aborted) Object.assign(current, found);
    })();
    const tailscale = (async () => {
      if (!nativeTailscale) return;
      // The switch off is the row's own answer: absent, not a state.
      const found = await nativeTailscaleHealth(nativeTailscale, signal).catch(error => { console.warn(`[health] 读不到内置 Tailscale 节点：${messageOf(error)}`); });
      if (!signal.aborted && found !== undefined) current.tailscale = found;
    })();
    const node = (async () => {
      if (!harnessNode) return;
      const found = await harnessNode();
      if (!signal.aborted) current.harnessNode = found;
    })().catch(error => { if (!signal.aborted) console.warn(`[health] 读不到 Harness 用的 Node：${messageOf(error)}`); });
    const links = (async () => {
      const found = await skills?.();
      if (!signal.aborted && found?.length) current.skills = found;
    })();
    const tools = (async () => {
      if (process.platform !== 'darwin') return;
      const code = await xcodeSelect();
      if (!signal.aborted && code) current.xcodeToolsMissing = true;
    })();
    // All end before the check does: a doctor that fails still leaves the origins' answers.
    current.done = Promise.allSettled([doctor(current, signal), probes, disk, node, native, tailscale, links, tools]).then(([checked, probed, , , nativeResult, nodeResult]) => {
      if (signal.aborted) {
        current.state = 'cancelled';
        return;
      }
      const failure = checked.status === 'rejected' ? checked.reason : probed.status === 'rejected' ? probed.reason
        : nativeResult.status === 'rejected' ? new Error('未能完成原生主机状态检查。')
        : nodeResult.status === 'rejected' ? new Error('未能读取内置 Tailscale 节点的状态。') : undefined;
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

  async function act(input: Record<string, unknown>, verify: () => void): Promise<{ run?: HealthRunView }> {
    const { action, target } = input;
    const shape = action === 'prune' ? !nativeLinux && Object.keys(input).length === 2 && typeof target === 'string' && pruneTargets.has(target)
      : (action === 'run' || action === 'cancel') && Object.keys(input).length === 1;
    if (!shape) throw new PfError('HTTP-400', nativeLinux ? 'Expected action run or cancel.' :
      'Expected action run, cancel or prune {target: scratch|capsules|rebuildables}.');
    if (closing.signal.aborted) throw new PfError('HTTP-503', '主机正在关闭，请稍后再试。');
    verify();
    if (action === 'run') {
      if (run?.state !== 'running') launch();
      return view();
    }
    if (action === 'prune') {
      // A prune deletes: never folded into a check already running, which would not prune.
      if (run?.state === 'running') throw new PfError('HTTP-409', '正在检查，请等这次检查结束后再清理。', new GoRawJSON(JSON.stringify({ code: 'busy' })));
      launch(target as PruneTarget);
      return view();
    }
    if (run?.state !== 'running') throw new PfError('HTTP-409', '没有进行中的检查。', new GoRawJSON(JSON.stringify({ code: 'no-run' })));
    run.abort.abort();
    await run.done;
    return view();
  }

  async function read(_principal: Principal, { verify }: { verify(): void }, _signal: AbortSignal) {
    const answer = view();
    verify();
    return answer;
  }

  function change(_principal: Principal, { body, verify }: { body: Record<string, unknown>; verify(): void }, _signal: AbortSignal) {
    return act(body, verify);
  }

  async function close(): Promise<void> {
    closing.abort();
    run?.abort.abort();
    await run?.done;
  }

  return { read, change, close, get busy() { return run?.state === 'running'; } };
}
