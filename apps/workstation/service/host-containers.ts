import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  cleanOutput, cliLinks, defaultEngineTimeouts, installedEngine, installEngine, linkCli, pinnedRelease, pruneVersions,
  reapInstallLeftovers, writeCurrent,
} from './container-engine-install.ts';
import type { EngineInstallTimeouts, KiriRelease } from './container-engine-install.ts';
import { HttpError, record } from './http.ts';
import type { Data } from './http.ts';
import { askSupervisor, bundleBootstrap, bundleSupervised, hostRoute } from './supervisor.ts';
import { fail, messageOf, StepFailure } from './tool-install.ts';

// 设置 → 主机 → 开发环境 → 容器引擎 (polyforge#286 dev.31): Kiri on this host, for its terminals and agents (`docker`
// on PATH, /var/run/docker.sock). The engine is the Bundle launcher's fifth component (launcher/container-engine.mjs:
// start, stop, crash restarts, the switch <state>/containers/engine.json, which only it writes), run as root by the
// image's engine gate (kiri/engine-gate.mjs) in a privileged container. This station installs it on demand
// (container-engine-install.ts: the pinned package, ~/.local/bin/docker and the buildx plugin) and asks the launcher
// over its control socket (`{command:'containers', action}`).
// GET /api/host/containers reports one state (ContainersView) and POST {action: enable|disable|cancel} changes it; both
// have /api/host/aihub's gates: a host login cookie (a step agent never holds one, so it cannot reach this route), an
// explicit Origin equal to the one this request's Host matched for the POST, admitted as a write, only under the Bundle
// launcher. A step agent does reach the engine itself, through its socket: that is what the engine is for.
// One install or start runs at a time; it ends with the station (an install's scratch directory is removed by the
// next station, a start the launcher finishes on its own).

export const hostContainersRoute = '/api/host/containers';
/** Where the docker CLI and every Docker client find the engine (the gate links it to /run/kiri/docker.sock). */
export const dockerSocket = '/var/run/docker.sock';

export type ContainersState = 'unsupported' | 'off' | 'installing' | 'starting' | 'running' | 'error';
type JobStep = 'download' | 'verify' | 'extract' | 'check' | 'start';
type ContainersJob = { step: JobStep; version?: string; download?: { received: number; total?: number }; elapsedMs: number };
/** GET /api/host/containers (what the settings page builds on). */
export type ContainersView = {
  state: ContainersState;
  /** The launcher's switch (engine.json). */
  enabled: boolean;
  /** The Kiri version this station installs. */
  pinned?: string;
  /** The version installed (current). */
  installed?: string;
  /** The version the engine runs, while it runs. */
  version?: string;
  /** Where docker and its clients reach the engine; where the CLI and buildx are, when this station linked them. */
  socket: string;
  cli?: string;
  buildx?: string;
  job?: ContainersJob;
  /** A fixed code and its sentence, for unsupported and error. */
  reason?: string;
  message?: string;
  detail?: string;
};

type LauncherState = 'unsupported' | 'not-installed' | 'disabled' | 'starting' | 'running' | 'failed';
/** The launcher's status of the engine (launcher/container-engine.mjs). */
type LauncherStatus = { enabled: boolean; state: LauncherState; support?: string; version?: string; reason?: string; log?: string[] };

export type ContainersTimeouts = EngineInstallTimeouts & {
  launcherStatusMs: number; launcherStartMs: number; launcherStopMs: number;
  /** A failed job's reason stays this long (or until the next action). */
  keepFailedMs: number;
};
const defaultTimeouts: ContainersTimeouts = {
  ...defaultEngineTimeouts,
  // The launcher bounds a start near 60 s (its readiness), a stop near 30 s (launcher/container-engine.mjs).
  launcherStatusMs: 5_000, launcherStartMs: 90_000, launcherStopMs: 60_000, keepFailedMs: 10 * 60_000,
};
const launcherStates = new Set<LauncherState>(['unsupported', 'not-installed', 'disabled', 'starting', 'running', 'failed']);
const reasonPattern = /^[a-z][a-z0-9-]{0,63}$/;
const versionPattern = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const actions = new Set(['enable', 'disable', 'cancel']);

/** The page's sentence for each fixed code (a refused POST, an error or unsupported state). */
export const codeText: Record<string, string> = {
  'not-supervised': '此主机不由 Bundle 引导程序运行，不能在应用内开启容器引擎。',
  platform: '此主机的平台没有可安装的 Kiri（只支持 Linux amd64 与 arm64）。',
  'image-outdated': '主机镜像太旧，没有运行容器引擎所需的组件。请先更新主机镜像。',
  'not-privileged': '主机容器没有以特权方式启动，不能运行容器引擎。Linux 主机需要重新运行安装器，Mac 需要更新应用后重启本机主机。',
  'engine-image-outdated': '主机镜像太旧，没有运行容器引擎所需的组件。请先更新主机镜像。',
  'engine-not-privileged': '主机容器没有以特权方式启动，不能运行容器引擎。',
  'engine-not-installed': '容器引擎尚未安装。',
  'engine-start-failed': '容器引擎没能启动。',
  'engine-not-ready': '容器引擎启动后没有就绪。',
  'engine-exited': '容器引擎意外退出，正在自动重启。',
  'engine-busy': '上一次运行的容器引擎还没有停下，稍后自动重试。',
  'engine-gate-unavailable': '主机里负责以 root 启动容器引擎的程序没有响应。',
  'engine-data-invalid': '容器引擎的数据目录不可用。',
  'operation-in-progress': '主机正在进行另一项启停，请稍后再试。',
  'supervisor-unavailable': '无法连接主机的引导程序。',
  'supervisor-timeout': '主机的引导程序没有及时回答。',
  'supervisor-response-invalid': '主机的引导程序的回答无效。',
  'invalid-command': '主机的引导程序不认识容器引擎的命令。',
};
const sentence = (code: string) => codeText[code] ?? `主机的引导程序拒绝了这次操作（${code}）。`;

/** The launcher's status, checked field by field; undefined when it is not one. */
export function launcherStatusFrom(value: unknown): LauncherStatus | undefined {
  const doc = record(value);
  const state = doc?.state;
  if (!doc || typeof state !== 'string' || !launcherStates.has(state as LauncherState)) return;
  const code = (key: string) => typeof doc[key] === 'string' && reasonPattern.test(doc[key] as string) ? doc[key] as string : undefined;
  const log = Array.isArray(doc.log) ? doc.log.flatMap(item => typeof item === 'string'
    ? [item.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 300)] : []).filter(Boolean).slice(-40) : undefined;
  const version = typeof doc.version === 'string' && versionPattern.test(doc.version) ? doc.version : undefined;
  const support = code('support');
  const reason = code('reason');
  return { enabled: doc.enabled === true, state: state as LauncherState, ...(support ? { support } : {}),
    ...(version ? { version } : {}), ...(reason ? { reason } : {}), ...(log?.length ? { log } : {}) };
}

type Job = {
  id: string; step: JobStep; started: number; version?: string; received?: number; total?: number;
  abort: AbortController; done: Promise<void>;
};
type Failed = { reason: string; message: string; detail?: string; at: number };

type HostContainersOptions = {
  /** The station's state directory (PF_STATION_STATE), the launcher's too: components/control.sock, containers/. */
  state: string;
  /** The bootstrap whose presence marks a Bundle host; tests point it at a fake. */
  bootstrap?: string;
  /** The station's own reason not to write under HOME (station-preflight.ts): the engine stays unavailable. */
  stationIssue?: string;
  /** The install's fetch and release; tests serve their own package. */
  request?: typeof fetch;
  release?: KiriRelease;
  timeouts?: Partial<ContainersTimeouts>;
  platform?: string;
  arch?: string;
  home?: string;
  /**
   * oci-fixup.mjs, which src.ts finds beside itself (config.ociFixup: this module is loaded by tools that compile it as
   * CommonJS, where import.meta does not exist); linkCli copies it beside Kiri's docker CLI.
   */
  fixup: string | undefined;
};

export function createHostContainers({ state, bootstrap = bundleBootstrap, stationIssue, request, release: given,
  timeouts: overrides = {}, platform = process.platform, arch = process.arch, home = homedir(), fixup }: HostContainersOptions) {
  const timeouts = { ...defaultTimeouts, ...overrides };
  const control = join(state, 'components', 'control.sock');
  const release = given ?? pinnedRelease(platform, arch);
  const closing = new AbortController();
  let job: Job | undefined;
  let quick: Promise<unknown> | undefined;
  let failed: Failed | undefined;
  const now = () => performance.now();
  const supervised = () => bundleSupervised(bootstrap, state);
  const shown = (path: string) => home.length > 1 && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;

  reapInstallLeftovers(state);
  // An installed engine's links get this Bundle's docker wrapper and fixup (linkCli): only links already ours.
  // enable waits for it: the two never write the same files at once.
  const linked = stationIssue ? undefined : installedEngine(state);
  const refreshed = linked ? linkCli(state, home, linked, { fixup, create: false }).then(() => undefined,
    error => console.warn(`[containers] 没能更新 docker 命令的包装：${cleanOutput(messageOf(error), home)}`)) : Promise.resolve();

  /** One request to the launcher: its status, or a StepFailure with its fixed code. */
  async function ask(action: 'status' | 'start' | 'stop' | 'restart', timeoutMs: number): Promise<LauncherStatus> {
    let answer: Data;
    try { answer = await askSupervisor(control, { command: 'containers', action }, timeoutMs); }
    catch (error) {
      const code = messageOf(error);
      const known = reasonPattern.test(code) ? code : 'supervisor-unavailable';
      fail(known, sentence(known));
    }
    if (typeof answer.error === 'string') {
      const code = reasonPattern.test(answer.error) ? answer.error : 'engine-start-failed';
      fail(code, sentence(code));
    }
    const status = launcherStatusFrom(answer.value);
    if (!status) fail('supervisor-response-invalid', sentence('supervisor-response-invalid'));
    return status;
  }

  /** Why this host cannot have the engine, before the launcher is asked; undefined when it may. */
  function blocked(): { reason: string; message: string } | undefined {
    if (stationIssue) return { reason: 'station-issue', message: stationIssue };
    if (!release) return { reason: 'platform', message: sentence('platform') };
    if (!supervised()) return { reason: 'not-supervised', message: sentence('not-supervised') };
  }

  async function view(): Promise<ContainersView> {
    const installed = installedEngine(state);
    const links = cliLinks(home);
    const base = { socket: dockerSocket, ...(release ? { pinned: release.version } : {}), ...(installed ? { installed } : {}),
      ...(installed ? { cli: shown(links.docker), buildx: shown(links.buildx) } : {}) };
    const stop = blocked();
    if (stop) return { ...base, state: 'unsupported', enabled: false, ...stop };
    let launcher: LauncherStatus | undefined;
    let error: StepFailure | undefined;
    try { launcher = await ask('status', timeouts.launcherStatusMs); }
    catch (caught) { error = caught instanceof StepFailure ? caught : new StepFailure('supervisor-unavailable', sentence('supervisor-unavailable')); }
    const enabled = launcher?.enabled ?? false;
    const running = job;
    if (running) {
      const shownJob: ContainersJob = { step: running.step, elapsedMs: Math.round(now() - running.started),
        ...(running.version ? { version: running.version } : {}),
        ...(running.received !== undefined ? { download: { received: running.received, ...(running.total ? { total: running.total } : {}) } } : {}) };
      return { ...base, enabled, job: shownJob, state: running.step === 'start' ? 'starting' : 'installing' };
    }
    if (failed && now() - failed.at > timeouts.keepFailedMs) failed = undefined;
    if (!launcher) return { ...base, state: 'error', enabled, reason: error!.reason, message: error!.message };
    if (launcher.state === 'unsupported') {
      const reason = launcher.support ?? 'not-privileged';
      return { ...base, state: 'unsupported', enabled, reason, message: sentence(reason) };
    }
    const failure = failed && { reason: failed.reason, message: failed.message, ...(failed.detail ? { detail: failed.detail } : {}) };
    if (launcher.state === 'disabled' || (launcher.state === 'not-installed' && !enabled)) {
      return { ...base, state: failure ? 'error' : 'off', enabled, ...failure };
    }
    if (launcher.state === 'not-installed') return { ...base, state: 'error', enabled, reason: 'engine-not-installed', message: sentence('engine-not-installed') };
    if (launcher.state === 'failed') {
      const reason = launcher.reason ?? 'engine-start-failed';
      return { ...base, state: 'error', enabled, version: launcher.version, reason, message: sentence(reason),
        ...(launcher.log ? { detail: cleanOutput(launcher.log.join('\n'), home) } : {}) };
    }
    if (launcher.state === 'running') return { ...base, state: 'running', enabled, ...(launcher.version ? { version: launcher.version } : {}) };
    return { ...base, state: 'starting', enabled };
  }

  /** enable: the pinned version installed (and linked) if it is not yet, then the launcher's start (restart onto it). */
  async function enable(current: Job): Promise<void> {
    const signal = AbortSignal.any([current.abort.signal, closing.signal]);
    let version = installedEngine(state);
    let replaced = false;
    if (version !== release!.version) {
      current.version = release!.version;
      version = await installEngine({ state, signal, request, release: release!, timeouts, home, progress: update => {
        if (update.step) current.step = update.step;
        if (update.received !== undefined) current.received = update.received;
        if (update.total !== undefined) current.total = update.total;
      } }).finally(() => {
        current.received = undefined;
        current.total = undefined;
      });
      signal.throwIfAborted();
      writeCurrent(state, version);
      replaced = true;
    }
    await refreshed;
    await linkCli(state, home, version, { fixup });
    current.step = 'start';
    const launcher = await ask('status', timeouts.launcherStatusMs);
    // A running engine of another version restarts on the new one; a start otherwise.
    const after = replaced && launcher.state === 'running' && launcher.enabled ? await ask('restart', timeouts.launcherStartMs)
      : await ask('start', timeouts.launcherStartMs);
    await pruneVersions(state, [version, after.version]);
  }

  function launch(): Job {
    const current: Job = { id: randomUUID(), step: 'download', started: now(), abort: new AbortController(), done: Promise.resolve() };
    if (installedEngine(state) === release!.version) current.step = 'start';
    job = current;
    failed = undefined;
    current.done = enable(current).then(() => undefined, (error: unknown) => {
      // Cancelled (or the station closing): the engine stays as it was, nothing to report.
      if (closing.signal.aborted || current.abort.signal.aborted) return;
      const reason = error instanceof StepFailure ? error.reason : 'install-failed';
      const message = error instanceof StepFailure ? error.message : `开启容器引擎失败：${cleanOutput(messageOf(error), home)}`;
      const detail = error instanceof StepFailure ? error.detail : undefined;
      failed = { reason, message, at: now(), ...(detail ? { detail } : {}) };
      console.error(`[containers] 开启容器引擎失败（${reason}）：${message}${detail ? `\n${detail}` : ''}`);
    }).finally(() => { if (job === current) job = undefined; });
    return current;
  }

  const busyRefusal = () => new HttpError(409, sentence('operation-in-progress'), { code: 'operation-in-progress' });

  function refusal(error: unknown): HttpError {
    if (error instanceof HttpError) return error;
    if (error instanceof StepFailure) {
      const status = error.reason.startsWith('supervisor-') ? 503 : error.reason === 'operation-in-progress' ? 409 : 502;
      return new HttpError(status, error.message, { code: error.reason, ...(error.detail ? { detail: error.detail } : {}) });
    }
    return new HttpError(500, `出错：${cleanOutput(messageOf(error), home)}`);
  }

  /** Stops an install under way and waits for it; a start already asked of the launcher runs on (the launcher's). */
  async function stopJob(): Promise<Job | undefined> {
    const current = job;
    if (!current) return;
    if (current.step === 'start') throw busyRefusal();
    current.abort.abort();
    await current.done;
    return current;
  }

  async function act(input: Data, verify: () => void): Promise<ContainersView> {
    const { action } = input;
    if (typeof action !== 'string' || !actions.has(action) || Object.keys(input).length !== 1) {
      throw new HttpError(400, 'Expected action enable, disable or cancel.');
    }
    if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
    const stop = blocked();
    if (stop) throw new HttpError(409, stop.message, { code: stop.reason });
    verify();
    if (quick || job?.abort.signal.aborted) throw busyRefusal();
    if (action === 'enable') {
      if (job) return view();
      const launcher = await ask('status', timeouts.launcherStatusMs).catch(error => { throw refusal(error); });
      verify();
      if (launcher.state === 'unsupported') {
        const reason = launcher.support ?? 'not-privileged';
        throw new HttpError(409, sentence(reason), { code: reason });
      }
      if (job || quick) throw busyRefusal();
      launch();
      return view();
    }
    const pending = (async () => {
      if (action === 'cancel') {
        const current = await stopJob();
        if (!current) throw new HttpError(409, '没有进行中的安装。', { code: 'no-job' });
        failed = undefined;
        return;
      }
      await stopJob();
      await ask('stop', timeouts.launcherStopMs).catch(error => { throw refusal(error); });
      failed = undefined;
    })();
    quick = pending;
    try { await pending; } finally { quick = undefined; }
    return view();
  }

  /** GET and POST `{action}` of /api/host/containers. POST is a write (station.ts admits it). */
  const handle = hostRoute(hostContainersRoute, 'container engine route', 256, { get: () => view(), async post(input, verify) {
    verify();
    return [200, await act(input, verify)];
  } });

  async function close(): Promise<void> {
    closing.abort();
    job?.abort.abort();
    await Promise.allSettled([job?.done, quick]);
  }

  return { handle, view, act, close, get busy() { return job !== undefined || quick !== undefined; } };
}
