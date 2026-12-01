import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { LOCAL_ORIGIN } from '../launcher/bridge.ts';
import type { LocalStartStep } from '../launcher/bridge.ts';
import { KiriDeployments, isContainer, mapping, sameMapping } from './kiri-deployments.ts';
import type { Deployment, Staged } from './kiri-deployments.ts';
import { compareVersions } from './kiri-update-config.mjs';
import { bundledEngine, engineResources, readyRuntime, runtimeFiles } from './kiri-runtime.ts';
import type { Runtime } from './kiri-runtime.ts';
import { describeResources, kiriEnv, limitsApplied, listDaemons, readSavedLimits, saveResources as saveLimits, stopDaemons,
  thisMac, wantedLimits } from './local-resources.ts';
import type { KiriDaemons } from './local-resources.ts';
import { localSecret, localSessionToken } from './local-auth.ts';
import { exportVolumes, inspectLocal, LOCAL_EXPORT_BUSY, workspaceFolder } from './local-data.ts';
import type { Docker } from './local-data.ts';
import { OTHER_KIRI_ENGINE } from '../shared/local-workstation-bridge.ts';
import type { LocalExportPhase, LocalExportResult, LocalResources, LocalRestartResult, LocalUpdatePhase } from '../shared/local-workstation-bridge.ts';
import type { UpdateResult } from './local-update.ts';

const execute = promisify(execFile);
const seedFiles = ['start.mjs', 'seed-manifest.json', 'seed.tar'];
const startFailure = '无法启动本机，请检查本地运行环境后重试。';
const stopFailure = '无法停止本机，请检查本地运行环境。';
const restartBusy = '本机正在启动、更新、导出或停止，请稍后再重启。';
const restartFailure = '无法重启本机，请检查本地运行环境后重试。';
const unavailableUpdate = '此安装包不支持更新本机。';
const bundlePath = '/opt/polyforge/bootstrap/bundle.mjs';
const bundleRecovery = '本机更新结果无法确认，可能仍在恢复，请检查本地运行环境。';
const outputLimit = 8192;
const probeBundle = `
try {
  require('node:fs').lstatSync(process.argv[1]);
  process.stdout.write('present');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  process.stdout.write('absent');
}
`;

// The private stdin pipe is the only input to this trusted entry point. Never
// forward subprocess output or exception properties to the UI or the log.
const runKiri = `
import { pathToFileURL } from 'node:url';
const [script, entry] = process.argv.slice(1);
process.stdin.setEncoding('utf8');
let input = '';
for await (const chunk of process.stdin) input += chunk;
const result = await (await import(pathToFileURL(script).href))[entry](JSON.parse(input));
process.stdout.write(JSON.stringify(result) + '\\n');
`;

function childEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(NODE_|ELECTRON_)/.test(key)) delete env[key];
  }
  for (const key of ['PF_STATION_PASSWORD', 'DOCKER_CONFIG', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS',
    'DOCKER_TLS_VERIFY', 'DOCKER_API_VERSION', 'DOCKER_DEFAULT_PLATFORM', 'KIRI_SOCKET']) delete env[key];
  return env;
}

async function invokeKiri(directory: string, action: 'start' | 'switch', options: object): Promise<unknown> {
  const command = execute(process.execPath, ['--input-type=module', '--eval', runKiri,
    join(directory, `${action}.mjs`), `${action}Local`], {
    cwd: directory, env: { ...childEnv(), ELECTRON_RUN_AS_NODE: '1' }, maxBuffer: 8192,
  });
  command.child.stdin?.on('error', () => { /* The child may exit before reading the pipe. */ }).end(JSON.stringify(options));
  const line = (await command).stdout.replace(/\r?\n$/, '');
  if (/[\r\n]/.test(line)) throw new Error('Invalid Kiri result.');
  return JSON.parse(line);
}

function liveId(value: unknown) {
  const result = value as { container: unknown; origin: unknown; url: unknown };
  if (result?.origin !== LOCAL_ORIGIN || result.url !== `${LOCAL_ORIGIN}/app/` || !isContainer(result.container)) {
    throw new Error('Invalid Kiri container result.');
  }
  return result.container;
}

function docker(runtime: Runtime, args: string[], signal?: AbortSignal) {
  return execute(runtime.dockerPath, ['--context', 'kiri', ...args], {
    env: childEnv(), signal, timeout: 30_000, maxBuffer: outputLimit,
  });
}

/** The Kiri Docker CLI for local-data.ts: trimmed stdout, 30 s unless `timeout` says otherwise. */
function kiriDocker(runtime: Runtime): Docker {
  return async (args, { signal, timeout = 30_000 } = {}) => (await execute(runtime.dockerPath, ['--context', 'kiri', ...args], {
    env: childEnv(), signal, timeout, maxBuffer: outputLimit,
  })).stdout.trim();
}

async function verifyContext(runtime: Runtime, signal?: AbortSignal) {
  const { stdout } = await docker(runtime, ['context', 'inspect', 'kiri', '--format', '{{.Endpoints.docker.Host}}'], signal);
  const endpoint = stdout.trim();
  if (!/^unix:\/\/\/[^\r\n]+$/.test(endpoint) || endpoint !== runtime.endpoint) throw new Error('Unexpected Kiri endpoint.');
}

async function stopContainer(id: string, runtime: Runtime) {
  try {
    await verifyContext(runtime);
    await docker(runtime, ['container', 'stop', id]);
  } catch {
    throw new Error(stopFailure);
  }
}

function bundleVersion(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128) return false;
  const semver = value.replace(/^v/, '');
  try { compareVersions(semver, semver); return true; }
  catch { return false; }
}

async function upgradeBundle(runtime: Runtime, id: string, version: string): Promise<UpdateResult> {
  const child = spawn(runtime.dockerPath, ['--context', 'kiri', 'exec', id, 'node', bundlePath, 'upgrade', version], {
    env: childEnv(), stdio: ['ignore', 'pipe', 'ignore'],
  });
  // Drain output even if it exceeds the expected receipt size. Killing the Docker
  // CLI during a switch would lose the result while the updater may still run.
  let size = 0;
  const output: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size <= outputLimit) output.push(chunk);
  });
  const [code] = await once(child, 'close');
  if (code === null || size > outputLimit) throw new Error('Missing Bundle upgrade result.');
  const result = JSON.parse(Buffer.concat(output).toString('utf8'));
  if (result?.status === 'recovery-required') return { status: 'recovery-required', message: bundleRecovery };
  if (code !== 0 || !bundleVersion(result?.version)) throw new Error('Invalid Bundle upgrade result.');
  if (result.status === 'upgraded' && result.version === version) {
    return { status: 'switched', kind: 'bundle', message: `本机已更新到 ${version}。` };
  }
  if (result.status === 'rolled-back') {
    return { status: 'rolled-back', kind: 'bundle', message: '本机更新失败，已恢复更新前的版本。' };
  }
  if (result.status === 'unchanged') return refusedUpdate(result.reason, '本机未更新，请稍后重试。');
  throw new Error('Unconfirmed Bundle upgrade.');
}

const busy = '本机未更新：主机正忙（有终端或会话在运行，或正在安装）。请关闭终端或等它们结束后重试。';
const notMaintained = '本机未更新：主机未能进入维护状态，请稍后重试。';
const notDownloaded = '本机未更新：无法下载或验证更新，请检查网络后重试。';
/**
 * Why the host kept its version, by the reason the Bundle runtime (workstation/bundle/runtime.mjs upgrade) or the image
 * switch (workstation/kiri/switch.mjs) reported. Only these fixed sentences reach the page: the reason itself is
 * subprocess output.
 */
const refusals: Record<string, string> = {
  'maintenance-busy': busy,
  'daemon-busy': '本机未更新：pf 还有任务在运行，请等任务结束后重试。',
  'operation-in-progress': '本机未更新：主机正在进行另一次更新或重启，请稍后重试。',
  'switch-in-progress': '本机未更新：主机正在进行另一次更新，请稍后重试。',
  'components-not-ready': '本机未更新：主机服务尚未就绪，请稍后重试。',
  'channel-version-changed': '本机未更新：更新频道的版本刚刚变化，请重新检查更新。',
  'maintenance-auth-failed': notMaintained,
  authenticate: notMaintained,
  'maintenance-unconfirmed': notMaintained,
  'daemon-idle-unconfirmed': notMaintained,
  'daemon-unconfirmed': notMaintained,
  'daemon-changed': notMaintained,
  'channel-invalid': notDownloaded,
  'channel-unavailable': notDownloaded,
  'manifest-invalid': notDownloaded,
  'signature-invalid': notDownloaded,
  'archive-download-failed': notDownloaded,
  'archive-size-mismatch': notDownloaded,
  'archive-digest-mismatch': notDownloaded,
  'archive-layout-invalid': notDownloaded,
};

/** The outcome of an update the host declined; `fallback` for a reason without its own sentence. */
export function refusedUpdate(reason: unknown, fallback: string): UpdateResult {
  if (reason === 'version-not-newer') return { status: 'unchanged', message: '本机已是最新版本。' };
  return { status: 'failed', message: typeof reason === 'string' && Object.hasOwn(refusals, reason) ? refusals[reason] : fallback };
}

// Keep recovery evidence limited to the fields and enums returned by switch.mjs.
const reasons = new Set(['ok', 'switch-in-progress', 'prepare-candidate', 'verify-previous', 'authenticate',
  'maintenance-unconfirmed', 'maintenance-busy', 'snapshot', 'revalidate-before-stop', 'stop-previous',
  'launch-candidate', 'health-candidate', 'recover-context', 'remove-candidate', 'verify-rollback',
  'launch-rollback', 'health-rollback']);
const maintenance = new Set(['not-entered', 'unknown', 'entered', 'released', 'ended']);

function switchResult(value: unknown, id: string, previous: Deployment, staged: Staged) {
  const result = value as Record<string, unknown>;
  const status = result?.status;
  if (result?.previousContainer !== id || !sameMapping(mapping(result.previous), previous) ||
      (status !== 'switched' && status !== 'rolled-back' && status !== 'unchanged' && status !== 'recovery-required')) {
    throw new Error('Unrecognized Kiri switch result.');
  }
  const candidate = result.candidate === undefined ? undefined : mapping(result.candidate);
  if (candidate && (candidate.imageId !== staged.deployment.imageId || candidate.volumes.state === previous.volumes.state ||
      candidate.volumes.state === 'polyforge-kiri-state')) throw new Error('Unexpected Kiri candidate mapping.');
  const text = (key: string, allowed: Set<string>) => typeof result[key] === 'string' && allowed.has(result[key]) ? result[key] : undefined;
  const evidence = { status, candidate, reason: text('reason', reasons), recoveryReason: text('recoveryReason', reasons),
    maintenance: text('maintenance', maintenance),
    candidateContainer: isContainer(result.candidateContainer) ? result.candidateContainer : undefined,
    rollbackContainer: isContainer(result.rollbackContainer) ? result.rollbackContainer : undefined };
  if (status === 'unchanged' || status === 'recovery-required') return { status, evidence };
  const container = liveId(result);
  const deployment = mapping(result.deployment);
  const confirmed = status === 'switched' ? candidate : previous;
  const expectedId = status === 'switched' ? evidence.candidateContainer : evidence.rollbackContainer;
  if (container === id || container !== expectedId || !confirmed || !sameMapping(deployment, confirmed)) {
    throw new Error('Unexpected running Kiri deployment.');
  }
  return { status, evidence, container, deployment: { ...(status === 'switched' ? staged.deployment : previous), ...deployment } };
}

const cancelled: UpdateResult = { status: 'cancelled', message: '' };
type ConfirmUpdate = (version: string, signal: AbortSignal, kind: 'bundle' | 'image') => Promise<boolean>;
type Phase = (phase: LocalUpdatePhase) => void;
type Update = { controller: AbortController; switching: boolean; done?: Promise<UpdateResult> };
type Export = { controller: AbortController; done: Promise<LocalExportResult> };
type Launch = { ready: Promise<void>; controller: AbortController; password: string; deployment: Deployment;
  runtime?: Runtime; id?: string; update?: Update; export?: Export; closing?: Promise<void>;
  /** A restart that applies new Kiri limits (restart()); the host is not running meanwhile. */
  restart?: Promise<void>;
  /** The running container's name, as inspected for its ID (Kiri's ~/Kiri folder is named after it). */
  named?: { id: string; name: string } };

export class LocalWorkstation {
  private launch?: Launch;
  private readonly directory: string;
  private readonly deployments: KiriDeployments;

  constructor(resourcesPath: string, private readonly userData: string, private readonly home: string,
    private readonly supported: boolean) {
    this.directory = join(resourcesPath, 'kiri');
    this.deployments = new KiriDeployments(this.directory, userData);
  }

  get busy() { return this.launch !== undefined; }
  get running() { return !!this.launch?.id && !this.launch.closing && !this.launch.restart; }
  get updating() { return !!this.launch?.update; }
  /** Whether an export can start now: the host runs, and no start, update, export or stop is in progress. */
  get canExport() {
    const launch = this.launch;
    return !!launch?.id && !!launch.runtime && !launch.closing && !launch.update && !launch.export && !launch.restart;
  }
  get canCancelUpdate() {
    const update = this.launch?.update;
    return !!update && !update.switching && !update.controller.signal.aborted;
  }

  unavailable(): string | null {
    if (!this.supported) return '本机仅支持 Mac ARM64 安装包。';
    try {
      if (!seedFiles.every(file => lstatSync(join(this.directory, file), { throwIfNoEntry: false })?.isFile())) {
        return '此安装包不支持本机。';
      }
      if (!runtimeFiles.every(file => lstatSync(join(this.directory, file), { throwIfNoEntry: false })?.isFile())) {
        return '此安装包不含本地运行环境。';
      }
      this.deployments.select();
      return null;
    } catch { return this.deployments.recoveryMessage; }
  }

  /** Starts the owned container. `step` hears 'runtime' and then 'container'; the caller's own 'interface' step follows. */
  async start(step: (step: LocalStartStep) => void = () => {}): Promise<boolean> {
    if (this.launch) throw new Error('本机正在启动、运行或停止。');
    const unavailable = this.unavailable();
    if (unavailable) throw new Error(unavailable);
    const { paths, deployment, reuse } = this.deployments.select();
    const controller = new AbortController();
    step('runtime');
    const ready = this.readyEngine(controller.signal, true).then(async runtime => {
      launch.runtime = runtime;
      launch.password = await localSecret(this.userData);
      controller.signal.throwIfAborted();
      // start.mjs loads the seed image when Kiri lacks it, runs the container and waits for the service to answer.
      step('container');
      // Once Docker starts, wait for the owned container ID so close() can stop it safely.
      launch.id = liveId(await invokeKiri(this.directory, 'start', { ...paths, ...runtime,
        password: launch.password, volumes: reuse ? deployment.volumes : undefined }));
    });
    const launch: Launch = { ready, controller, password: '', deployment };
    this.launch = launch;
    try {
      await ready;
      return !launch.closing;
    } catch {
      if (launch.closing) return false;
      launch.password = '';
      this.launch = undefined;
      throw new Error(startFailure);
    }
  }

  /**
   * Runs `kiri engine start` with the saved (or default) limits in KIRI_CPUS and KIRI_MEMORY_MIB; Kiri reads them only
   * when that start spawns its daemon. With `refresh`, a bundled engine that kept other limits is restarted once when
   * its VM runs no container (stopStaleEngine).
   */
  private async readyEngine(signal: AbortSignal, refresh: boolean): Promise<Runtime> {
    const limits = wantedLimits(await readSavedLimits(this.userData), thisMac());
    const env = { ...childEnv(), ...kiriEnv(limits) };
    const runtime = await readyRuntime(this.directory, this.userData, this.home, env, signal);
    if (!refresh || !await this.stopStaleEngine(runtime, limits, signal)) return runtime;
    return readyRuntime(this.directory, this.userData, this.home, env, signal);
  }

  /**
   * Before the host's container runs: stops the bundled daemon when Kiri reports other limits than `limits` and no
   * container runs in its VM, so the next engine start applies them. Never one another Kiri started, never with running
   * containers (the user's own). Resolves whether it stopped one.
   */
  private async stopStaleEngine(runtime: Runtime, limits: { cpus: number; memoryMiB: number }, signal: AbortSignal) {
    const engine = bundledEngine(this.userData);
    let daemons: KiriDaemons;
    try {
      daemons = await listDaemons(engine);
      if (daemons.other.length || !daemons.bundled.length) return false;
      if (limitsApplied(await engineResources(runtime, childEnv(), signal), limits) !== false) return false;
      if ((await docker(runtime, ['ps', '-q'], signal)).stdout.trim()) return false;
    } catch {
      signal.throwIfAborted();
      return false;
    }
    // A daemon that survives SIGKILL is woken again by the next engine start, with its old limits.
    await stopDaemons(engine, daemons.bundled, signal).catch(() => signal.throwIfAborted());
    return true;
  }

  /**
   * Restarts the host on a fresh bundled Kiri engine, so the saved limits apply: stops the container, stops the daemon
   * the bundled kiri started (SIGTERM, then SIGKILL after 30 s) and starts both again. When another Kiri started the
   * engine it stops nothing. A failure after the container stopped leaves the host stopped.
   */
  async restart(): Promise<LocalRestartResult> {
    const idle = () => {
      const launch = this.launch;
      return launch?.id && launch.runtime && !launch.closing && !launch.update && !launch.export && !launch.restart
        ? { launch, id: launch.id, runtime: launch.runtime } : undefined;
    };
    if (!idle()) return { ok: false, message: restartBusy };
    const engine = bundledEngine(this.userData);
    let daemons: KiriDaemons;
    let selected: ReturnType<KiriDeployments['select']>;
    try {
      daemons = await listDaemons(engine);
      selected = this.deployments.select();
    } catch { return { ok: false, message: restartFailure }; }
    if (daemons.other.length) return { ok: false, engine: 'other', message: OTHER_KIRI_ENGINE };
    const current = idle();
    if (!current) return { ok: false, message: restartBusy };
    const { launch, id, runtime } = current;
    const { paths, deployment, reuse } = selected;
    const signal = launch.controller.signal;
    const run = (async () => {
      await stopContainer(id, runtime);
      launch.id = undefined;
      await stopDaemons(engine, daemons.bundled, signal);
      const next = await this.readyEngine(signal, false);
      launch.runtime = next;
      signal.throwIfAborted();
      launch.id = liveId(await invokeKiri(this.directory, 'start', { ...paths, ...next,
        password: launch.password, volumes: reuse ? deployment.volumes : undefined }));
      launch.deployment = deployment;
    })();
    launch.restart = run;
    try {
      await run;
      return { ok: true };
    } catch {
      // The container still runs when it could not be stopped.
      if (launch.id === id) return { ok: false, message: stopFailure };
      if (!launch.closing && this.launch === launch) {
        launch.password = '';
        this.launch = undefined;
      }
      return { ok: false, message: restartFailure };
    } finally {
      launch.restart = undefined;
    }
  }

  /** This Mac's Kiri limits for the page; what the VM runs with only while the host runs. */
  async resources(): Promise<LocalResources> {
    const launch = this.launch;
    const runtime = launch?.id && !launch.closing && !launch.restart ? launch.runtime : undefined;
    const [saved, daemons, effective] = await Promise.all([
      readSavedLimits(this.userData),
      listDaemons(bundledEngine(this.userData)).catch((): KiriDaemons => ({ bundled: [], other: [] })),
      runtime ? engineResources(runtime, childEnv()) : undefined,
    ]);
    return describeResources({ machine: thisMac(), saved, effective, daemons });
  }

  /** Saves the page's limits (null: the defaults) in userData; they apply when the bundled engine next starts. */
  saveResources(value: unknown) {
    return saveLimits(this.userData, value);
  }

  sessionToken() {
    const launch = this.launch;
    if (!launch?.id || launch.closing) throw new Error('本机未运行。');
    return localSessionToken(launch.password);
  }

  update(confirm: ConfirmUpdate, phase: Phase): Promise<UpdateResult> {
    const launch = this.launch;
    if (launch?.export) return Promise.resolve({ status: 'failed', message: '正在导出数据，请在导出完成后再检查更新。' });
    if (!launch?.id || !launch.runtime || launch.closing || launch.update || launch.restart) return Promise.resolve(cancelled);
    const update: Update = { controller: new AbortController(), switching: false };
    launch.update = update;
    return update.done = this.runUpdate(launch, launch.id, launch.runtime, update, confirm, phase).finally(() => {
      launch.update = undefined;
    });
  }

  cancelUpdate() {
    if (this.canCancelUpdate) this.launch?.update?.controller.abort();
  }

  private async runUpdate(launch: Launch, id: string, runtime: Runtime, update: Update,
    confirm: ConfirmUpdate, phase: Phase): Promise<UpdateResult> {
    const signal = update.controller.signal;
    try {
      phase({ step: 'checking', text: '正在检查本机更新…' });
      await verifyContext(runtime, signal);
      const { stdout } = await docker(runtime, ['exec', id, 'node', '-e', probeBundle, bundlePath], signal);
      signal.throwIfAborted();
      const capability = stdout.trim();
      if (capability === 'absent') {
        if (!this.deployments.canUpdate) return { status: 'failed', message: unavailableUpdate };
        return this.runImageUpdate(launch, id, update, confirm, phase);
      }
      if (capability !== 'present') throw new Error('Invalid Bundle capability response.');
      await verifyContext(runtime, signal);
      const check = await docker(runtime, ['exec', id, 'node', bundlePath, 'check'], signal);
      signal.throwIfAborted();
      const { current, latest, upgradable } = JSON.parse(check.stdout);
      if (!bundleVersion(current) || !bundleVersion(latest) || typeof upgradable !== 'boolean' || (upgradable && current === latest)) {
        throw new Error('Invalid Bundle check result.');
      }
      if (!upgradable) return { status: 'unchanged', message: '当前没有可用的本机更新。' };
      if (!await confirm(latest, signal, 'bundle') || signal.aborted) return cancelled;
      await verifyContext(runtime, signal);
      signal.throwIfAborted();
      update.switching = true;
      phase({ step: 'installing', text: `正在更新本机 ${latest}，服务会短暂中断…` });
      const result = await upgradeBundle(runtime, id, latest);
      if (result.status !== 'recovery-required') return result;
    } catch {
      if (!update.switching) {
        if (signal.aborted) return cancelled;
        return { status: 'failed', message: '无法检查本机更新，请检查网络和本地运行环境后重试。' };
      }
    }
    // The container has not been replaced, but it may still be recovering.
    // Leave it available for recovery instead of stopping it during cleanup.
    launch.id = undefined;
    launch.password = '';
    return { status: 'recovery-required', message: bundleRecovery };
  }

  private async runImageUpdate(launch: Launch, id: string, update: Update,
    confirm: ConfirmUpdate, phase: Phase): Promise<UpdateResult> {
    const signal = update.controller.signal;
    let staged: Staged | undefined;
    let keepArchive = false;
    try {
      const { deployment: previous } = this.deployments.select();
      if (!previous.version || !sameMapping(previous, launch.deployment) || previous.sha256 !== launch.deployment.sha256 ||
          previous.version !== launch.deployment.version || previous.source !== launch.deployment.source) {
        throw new Error('The running and saved Kiri deployments do not match.');
      }
      const discovery = await this.deployments.discover(AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      signal.throwIfAborted();
      const version = discovery.release.version;
      if (compareVersions(version, previous.version) <= 0) {
        return { status: 'unchanged', message: '签名清单中的版本不高于当前本机版本。' };
      }
      if (discovery.release.imageId === previous.imageId) {
        return { status: 'unchanged', message: '签名清单未提供不同的主机镜像。' };
      }
      if (!await confirm(version, signal, 'image') || signal.aborted) return cancelled;
      phase({ step: 'downloading', text: `正在下载本机 ${version}…` });
      staged = await this.deployments.stage(discovery, AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]));
      signal.throwIfAborted();
      keepArchive = true;
      const attempt = this.deployments.begin(id, previous, staged);
      update.switching = true;
      phase({ step: 'switching', text: `正在切换本机 ${version}，服务会短暂中断…` });
      const result = switchResult(await invokeKiri(this.directory, 'switch', { container: id,
        ...launch.runtime, previous, manifest: staged.manifest, archive: staged.archive, password: launch.password }), id, previous, staged);
      this.deployments.saveOutcome(attempt, result.evidence);
      if (result.status === 'recovery-required') throw new Error('Unconfirmed Kiri deployment.');
      this.deployments.finish(result.deployment);
      if (result.container && result.deployment) {
        launch.id = result.container;
        launch.deployment = result.deployment;
      }
      keepArchive = result.status === 'switched';
      if (result.status === 'switched') return { status: 'switched', kind: 'image', message: `本机已更新到 ${version}。` };
      if (result.status === 'rolled-back') return { status: 'rolled-back', kind: 'image', message: '本机更新失败，已恢复原镜像与卷。' };
      return refusedUpdate(result.evidence.reason, '本机未更新，请检查本地运行环境后重试。');
    } catch {
      if (update.switching) {
        // Keep pending and both generations. The old ID may be gone and none of
        // the reported replacements is safe for the shell to stop.
        launch.id = undefined;
        launch.password = '';
        return { status: 'recovery-required', message: this.deployments.recoveryMessage };
      }
      if (keepArchive) return { status: 'recovery-required', message: this.deployments.recoveryMessage };
      if (signal.aborted) return cancelled;
      return { status: 'failed', message: '无法检查或下载本机更新，请检查网络后重试。' };
    } finally {
      if (staged && !keepArchive) await staged.cleanup().catch(() => {});
    }
  }

  /**
   * The Finder folder of workspace `name` (null: the workspace root) in Kiri's read-only ~/Kiri mount of the running
   * container under `home`; undefined when it is not there.
   */
  async workspaceFolder(home: string, name: string | null): Promise<string | undefined> {
    const launch = this.launch;
    const id = launch?.id;
    if (!launch || !id || !launch.runtime || launch.closing) return undefined;
    try {
      if (launch.named?.id !== id) launch.named = { id, name: (await inspectLocal(kiriDocker(launch.runtime), id)).name };
      return await workspaceFolder(home, launch.named.name, name);
    } catch { return undefined; }
  }

  /** Exports both data volumes to `folder` (see exportVolumes); busy while a start, update, export or stop runs. */
  exportData(home: string, folder: string, phase: (phase: LocalExportPhase) => void): Promise<LocalExportResult> {
    const launch = this.launch;
    const id = launch?.id;
    const runtime = launch?.runtime;
    if (!launch || !id || !runtime || !this.canExport) return Promise.resolve({ ok: false, message: LOCAL_EXPORT_BUSY });
    const controller = new AbortController();
    const signal = controller.signal;
    const done = (async (): Promise<LocalExportResult> => {
      try { await verifyContext(runtime, signal); }
      catch { return { ok: false, message: signal.aborted ? '导出已取消。' : '无法连接本地运行环境，未导出数据。' }; }
      return exportVolumes({ docker: kiriDocker(runtime), id, folder, home, phase, signal });
    })().finally(() => { launch.export = undefined; });
    launch.export = { controller, done };
    return done;
  }

  close(): Promise<void> | undefined {
    const launch = this.launch;
    if (!launch) return;
    this.cancelUpdate();
    // A cancelled export removes its file and unpauses the container before the stop below.
    launch.export?.controller.abort();
    launch.controller.abort();
    // Wait for the updater's switch or rollback result before stopping the owned
    // container. An image update can replace the container ID.
    return launch.closing ??= launch.ready.catch(() => {}).then(async () => {
      await launch.restart?.catch(() => {});
      await launch.update?.done;
      await launch.export?.done;
      if (launch.id && launch.runtime) await stopContainer(launch.id, launch.runtime);
    }).finally(() => {
      launch.password = '';
      this.launch = undefined;
    });
  }
}
