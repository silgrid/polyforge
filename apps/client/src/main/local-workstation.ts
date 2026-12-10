import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { newerRelease } from '@polyforge/shared';
import type { LocalStartStep } from '../launcher/bridge.ts';
import { HostBaseError } from './host-base.ts';
import type { BaseManifest, BaseProgress, HostBase } from './host-base.ts';
import { bundledEngine, engineResources, kiriDocker, readyRuntime, runtimeFiles } from './kiri-runtime.ts';
import type { Runtime } from './kiri-runtime.ts';
import { describeResources, kiriEnv, limitsApplied, listDaemons, readSavedLimits, saveResources, stopDaemons,
  thisMac, wantedLimits } from './local-resources.ts';
import type { KiriDaemons } from './local-resources.ts';
import { localSecret, localSessionToken } from './local-auth.ts';
import { macOwner } from './mac-owner.ts';
import type { MacOwner } from './mac-owner.ts';
import { exportVolumes, LOCAL_EXPORT_BUSY, workspaceFolder } from './local-data.ts';
import { readHostMode } from './host-mode.ts';
import type { MenuBarPhase } from './menu-bar.ts';
import { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';
import type {
  LocalExportPhase, LocalExportResult, LocalHostMode, LocalResources, LocalRestartResult, LocalUpdatePhase,
} from '../shared/local-workstation-bridge.ts';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import { rollbackReason, updateRefusal } from '../shared/bundle-update-reasons.ts';
import type { UpdateResult } from './local-update.ts';

const execute = promisify(execFile);
// start.mjs and release.json (this release, scripts/package-mac.mjs). The host image is not in the app (MACSPLIT,
// dev.31): host-base.ts downloads the channel's arm64 base into userData/host-base.
const kiriFiles = ['start.mjs', 'release.json'];
// The seedless host image downloads the channel's Bundle on its first start (boot/CONTRACT.md 附录 B2): an offline first
// start fails here, so the message says so (start.mjs's own reason never reaches the UI).
const startFailure = '无法启动本机，请检查本地运行环境后重试。首次启动需要联网：主机要从分发频道下载最新的 Bundle。';
const stopFailure = '无法停止本机，请检查本地运行环境。';
const restartBusy = '本机正在启动、更新、导出或停止，请稍后再重启。';
const restartFailure = '无法重启本机，请检查本地运行环境后重试。';
// Every Kiri image this app runs has it (kiri-pin.mjs MIN_BASE_LEVEL): stage 0, an executable
// (workstation/boot/CONTRACT.md §I1.1).
const bundlePath = '/opt/polyforge/bootstrap/bootloader';
const bundleRecovery = '本机更新结果无法确认，可能仍在恢复，请检查本地运行环境。';
const outputLimit = 8192;
// The Bundle launcher's own version rule (workstation/launcher/common.mjs versionPattern and versionParts).
const bundleVersionPattern = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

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

// The first start on dev.31 hands the volumes from node to root, the Mac's host user (kiri/start.mjs handVolumes),
// saying so on stderr; only these two exact lines are read from it.
export const LOCAL_HANDING = '正在把本机数据交给新的主机用户 root（只做一次，数据多时要几分钟）…';
export const LOCAL_HAND_FAILED = '本机数据没能全部交给新的主机用户 root，本机没有启动。点「重试」会接着做完（已交接的不再重做）；' +
  '仍失败时请退出 Polyforge 后重新打开再试。';
// A start that finds the host running (the background mode, or a crash) takes it over, or replaces it when the image or
// its configuration changed (kiri/start.mjs hostContainer, which says which on stderr).
export const LOCAL_ADOPTING = '正在接管后台运行的本机…';
export const LOCAL_REPLACING = '本机正在后台运行，这个版本需要重启它，会话会短暂中断…';
const kiriNotices = new Map([
  ['kiri-start hand-volumes', LOCAL_HANDING],
  ['kiri-start adopt', LOCAL_ADOPTING],
  ['kiri-start replace-running', LOCAL_REPLACING],
]);
/** A start that stopped because the volumes could not be handed to root; its message is LOCAL_HAND_FAILED. */
export class LocalHandError extends Error {
  constructor() { super(LOCAL_HAND_FAILED); }
}

/**
 * Runs start.mjs's startLocal(options) in Electron's Node and resolves its one-line JSON result. `notice` hears the
 * container step's line for what start.mjs said it does (LOCAL_HANDING, LOCAL_ADOPTING, LOCAL_REPLACING); a start that
 * failed handing the volumes to root rejects with LocalHandError.
 */
export async function startKiri(directory: string, options: object, notice: (line: string) => void = () => {}): Promise<unknown> {
  const command = execute(process.execPath, ['--input-type=module', '--eval', runKiri,
    join(directory, 'start.mjs'), 'startLocal'], {
    cwd: directory, env: { ...childEnv(), ELECTRON_RUN_AS_NODE: '1' }, maxBuffer: 8192,
  });
  command.child.stdin?.on('error', () => { /* The child may exit before reading the pipe. */ }).end(JSON.stringify(options));
  let handFailed = false;
  let partial = '';
  command.child.stderr?.on('data', (chunk: Buffer | string) => {
    const lines = (partial + String(chunk)).split('\n');
    partial = lines.pop()!.slice(-256);
    for (const line of lines) {
      const text = kiriNotices.get(line);
      if (text) notice(text);
      else if (line === 'kiri-start hand-volumes-failed') handFailed = true;
    }
  });
  let stdout: string;
  try { ({ stdout } = await command); }
  catch (error) { throw handFailed ? new LocalHandError() : error; }
  const line = stdout.replace(/\r?\n$/, '');
  if (/[\r\n]/.test(line)) throw new Error('Invalid Kiri result.');
  return JSON.parse(line);
}

function isContainer(id: unknown): id is string {
  return typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
}

/**
 * What start.mjs reports about the host image (workstation/kiri/README.md 「启动接口」): `reverted` and `held` mean the
 * app's own image failed its health gate and the previous image runs.
 */
export type LocalImageOutcome = 'current' | 'installed' | 'upgraded' | 'reverted' | 'held';
const imageOutcomes: readonly unknown[] = ['current', 'installed', 'upgraded', 'reverted', 'held'];

function liveId(value: unknown) {
  const result = value as { container: unknown; origin: unknown; url: unknown; image: unknown };
  if (result?.origin !== LOCAL_ORIGIN || result.url !== `${LOCAL_ORIGIN}/app/` || !isContainer(result.container) ||
      !imageOutcomes.includes(result.image)) {
    throw new Error('Invalid Kiri container result.');
  }
  return { id: result.container, image: result.image as LocalImageOutcome };
}

/**
 * startLocal's options (workstation/kiri/start.mjs): the downloaded base image (host-base.ts: its trusted base.json
 * and archive), this Mac's host-image.json, the Kiri runtime, the password and the owner. The built-in AIHub starts by
 * default on the Mac (plan P2); a state volume that already has its aihub/state.json keeps what it says. `dev`: a
 * 开发版 app's host is a 开发版 host (PF_STATION_DEV=1, read by the host on its first start only).
 */
export function localStartOptions(base: { base: string; archive: string }, userData: string, runtime: Runtime, password: string,
  owner: MacOwner | undefined, dev: boolean) {
  return { base: base.base, archive: base.archive, hostImage: join(userData, 'host-image.json'), ...runtime, password, owner,
    aihubDefault: true, dev };
}

/** 「正在下载主机镜像 <v>：12 MB / 480 MB」 */
export function downloadText({ version, received, total }: BaseProgress) {
  const mb = (bytes: number) => `${Math.floor(bytes / 1024 ** 2)} MB`;
  return `正在下载主机镜像 ${version}：${mb(received)} / ${mb(total)}`;
}

/** `docker --context kiri ARGS` with the app's child environment: trimmed stdout. */
function docker(runtime: Runtime, args: string[], signal?: AbortSignal, timeout?: number) {
  return kiriDocker(runtime.dockerPath, childEnv())(args, { signal, ...(timeout && { timeout }) });
}

/**
 * How long `docker stop` gives the host before it kills it: stage 0 sends stage 1 SIGTERM and kills its process group
 * 85 s later (boot/CONTRACT.md), so AIHub and the station end cleanly; 90 s as Linux's compose stop_grace_period and
 * workstation/kiri/start.mjs's own stop. Quitting the app may wait that long (app-quit.ts: 「正在保存本机现场…」).
 */
export const STOP_GRACE_SECONDS = 90;
/** The docker CLI's own limit for that stop: the grace and some margin. */
export const STOP_TIMEOUT_MS = 120_000;
export const stopArgs = (id: string) => ['container', 'stop', '--time', String(STOP_GRACE_SECONDS), id];

async function verifyContext(runtime: Runtime, signal?: AbortSignal) {
  const endpoint = await docker(runtime, ['context', 'inspect', 'kiri', '--format', '{{.Endpoints.docker.Host}}'], signal);
  if (!/^unix:\/\/\/[^\r\n]+$/.test(endpoint) || endpoint !== runtime.endpoint) throw new Error('Unexpected Kiri endpoint.');
}

async function stopContainer(id: string, runtime: Runtime) {
  try {
    await verifyContext(runtime);
    await docker(runtime, stopArgs(id), undefined, STOP_TIMEOUT_MS);
  } catch {
    throw new Error(stopFailure);
  }
}

function bundleVersion(value: unknown): value is string {
  const match = typeof value === 'string' && value.length <= 128 ? bundleVersionPattern.exec(value) : null;
  return !!match && !match[4]?.split('.').some(part => /^0\d+$/.test(part));
}

async function upgradeBundle(runtime: Runtime, id: string, version: string): Promise<UpdateResult> {
  const child = spawn(runtime.dockerPath, ['--context', 'kiri', 'exec', id, bundlePath, 'upgrade', version], {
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
    return { status: 'switched', message: `本机已更新到 ${version}。` };
  }
  if (result.status === 'rolled-back') {
    // A rollback the built-in AIHub caused names it (its snapshot, integrity or restore), as the host page does.
    return { status: 'rolled-back', message: `本机更新失败，已恢复更新前的版本。${rollbackReason(result.reason) ?? ''}` };
  }
  if (result.status === 'unchanged') return refusedUpdate(result.reason, '本机未更新，请稍后重试。', result.detail);
  throw new Error('Unconfirmed Bundle upgrade.');
}

/**
 * The outcome of an update the host declined, by the reason the Bundle runtime reported (the sentences are shared with
 * a page's own host update: shared/bundle-update-reasons.ts); `fallback` for a reason without its own sentence.
 */
export function refusedUpdate(reason: unknown, fallback: string, detail?: unknown): UpdateResult {
  if (reason === 'version-not-newer') return { status: 'unchanged', message: '本机已是最新版本。' };
  return { status: 'failed', message: updateRefusal(reason, '本机', detail) ?? fallback };
}

const cancelled: UpdateResult = { status: 'cancelled', message: '' };
type ConfirmUpdate = (version: string, signal: AbortSignal) => Promise<boolean>;
type Phase = (phase: LocalUpdatePhase) => void;
/** A start's step; `detail` is the image download's progress line. */
type Step = (step: LocalStartStep, detail?: string) => void;
/** Asked before a start downloads another image because the stored one is below the app's lowest base level. */
type AskImageUpgrade = (current: number, lowest: number) => Promise<boolean>;
type Update = { controller: AbortController; switching: boolean; done?: Promise<UpdateResult> };
type Export = { controller: AbortController; done: Promise<LocalExportResult> };
type Launch = { ready: Promise<void>; controller: AbortController; password: string;
  /** The run mode read when this host started (host-mode.ts): a saved change applies at the next start or restart. */
  mode: LocalHostMode;
  runtime?: Runtime; id?: string; update?: Update; export?: Export; closing?: Promise<void>;
  /** A restart that applies new Kiri limits (restart()); the host is not running meanwhile. */
  restart?: Promise<void> };

export class LocalWorkstation {
  private launch?: Launch;
  private readonly directory: string;
  /** What the last start reported about the host image (null before one finished). */
  private image: LocalImageOutcome | null = null;
  /** A 开发版 app: its host is a 开发版 host (localStartOptions). */
  private readonly dev: boolean;
  private readonly userData: string;
  private readonly home: string;
  private readonly supported: boolean;
  private readonly hostBase: HostBase;

  constructor(resourcesPath: string, userData: string, home: string, supported: boolean, hostBase: HostBase, dev = false) {
    this.dev = dev;
    this.userData = userData;
    this.home = home;
    this.supported = supported;
    this.hostBase = hostBase;
    this.directory = join(resourcesPath, 'kiri');
  }

  get busy() { return this.launch !== undefined; }
  get running() { return !!this.launch?.id && !this.launch.closing && !this.launch.restart; }
  get updating() { return !!this.launch?.update; }
  get imageOutcome() { return this.image; }
  /** The host runs and no start, update, export, restart or stop is in progress. */
  get idle() {
    const launch = this.launch;
    return !!launch?.id && !!launch.runtime && !launch.closing && !launch.update && !launch.export && !launch.restart;
  }
  /** Whether an export can start now (idle). */
  get canExport() { return this.idle; }
  /** The run mode of the host this app started (running, or starting, restarting, stopping); null when there is none. */
  get mode(): LocalHostMode | null { return this.launch?.mode ?? null; }
  /** The host's state for the menu bar (menu-bar.ts). */
  get phase(): Exclude<MenuBarPhase, 'unreachable'> {
    const launch = this.launch;
    if (!launch) return 'stopped';
    if (launch.closing) return 'stopping';
    if (launch.restart) return 'restarting';
    if (!launch.id) return 'starting';
    return launch.update ? 'updating' : 'running';
  }
  get canCancelUpdate() {
    const update = this.launch?.update;
    return !!update && !update.switching && !update.controller.signal.aborted;
  }

  unavailable(): string | null {
    if (!this.supported) return '本机仅支持 Mac ARM64 安装包。';
    const present = (file: string) => {
      try { return !!lstatSync(join(this.directory, file), { throwIfNoEntry: false })?.isFile(); }
      catch { return false; }
    };
    if (!kiriFiles.every(present)) return '此安装包不支持本机。';
    if (!runtimeFiles.every(present)) return '此安装包不含本地运行环境。';
    return null;
  }

  /**
   * Starts the owned container. `step` hears 'runtime', 'image' (with the download's progress while one runs) and
   * 'container'; the caller's own 'interface' step follows. `ask` is asked before a start replaces a stored image below
   * the app's lowest base level (host-base.ts ensure).
   */
  async start(step: Step = () => {}, ask: AskImageUpgrade = async () => false): Promise<boolean> {
    if (this.launch) throw new Error('本机正在启动、运行或停止。');
    const unavailable = this.unavailable();
    if (unavailable) throw new Error(unavailable);
    const controller = new AbortController();
    step('runtime');
    const ready = this.readyEngine(controller.signal, true).then(async runtime => {
      launch.mode = await readHostMode(this.userData);
      launch.runtime = runtime;
      // The image: the stored one, or the channel's (a first start, or one below the app's lowest base level).
      step('image');
      let shown = 0;
      const base = await this.hostBase.ensure({ ask, signal: controller.signal, progress: progress => {
        const now = Date.now();
        if (now - shown < 250 && progress.received < progress.total) return;
        shown = now;
        step('image', downloadText(progress));
      } });
      controller.signal.throwIfAborted();
      launch.password = await localSecret(this.userData);
      const owner = await macOwner();
      controller.signal.throwIfAborted();
      // start.mjs loads the base image when Kiri lacks its ID, runs the container (a new image on trial, falling back to
      // the previous one) and waits for the service to answer.
      step('container');
      // Once Docker starts, wait for the owned container ID so close() can stop it safely. The owner names the
      // built-in AIHub's administrator; it rides the Docker CLI's environment like the password.
      const live = liveId(await startKiri(this.directory,
        localStartOptions(this.hostBase.files(base), this.userData, runtime, launch.password, owner, this.dev),
        line => step('container', line)));
      launch.id = live.id;
      this.image = live.image;
    });
    const launch: Launch = { ready, controller, password: '', mode: 'foreground' };
    this.launch = launch;
    try {
      await ready;
      return !launch.closing;
    } catch (error) {
      if (launch.closing) return false;
      launch.password = '';
      this.launch = undefined;
      // The image's own reasons (no network on a first start, a refused download, an image below the app's level) and
      // a handover that did not finish say what to do; anything else is the general sentence.
      throw new Error(error instanceof HostBaseError || error instanceof LocalHandError ? error.message : startFailure);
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
      if (await docker(runtime, ['ps', '-q'], signal)) return false;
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
   * engine it stops nothing. With `engine: false` (a new run mode, which the container's arguments do not carry) only
   * the container stops and starts again, whoever started the engine. Either reads the saved run mode again. A failure
   * after the container stopped leaves the host stopped.
   */
  async restart({ engine: withEngine = true }: { engine?: boolean } = {}): Promise<LocalRestartResult> {
    const idle = () => {
      const launch = this.launch;
      return launch?.id && launch.runtime && !launch.closing && !launch.update && !launch.export && !launch.restart
        ? { launch, id: launch.id, runtime: launch.runtime } : undefined;
    };
    if (!idle()) return { ok: false, message: restartBusy };
    const engine = bundledEngine(this.userData);
    let daemons: KiriDaemons = { bundled: [], other: [] };
    if (withEngine) {
      try { daemons = await listDaemons(engine); }
      catch { return { ok: false, message: restartFailure }; }
      if (daemons.other.length) return { ok: false, engine: 'other', message: WORKSTATION_COPY.resources.userKiri };
    }
    const current = idle();
    if (!current) return { ok: false, message: restartBusy };
    const { launch, id, runtime } = current;
    const signal = launch.controller.signal;
    const run = (async () => {
      await stopContainer(id, runtime);
      launch.id = undefined;
      launch.mode = await readHostMode(this.userData);
      let next = runtime;
      if (withEngine) {
        await stopDaemons(engine, daemons.bundled, signal);
        next = await this.readyEngine(signal, false);
        launch.runtime = next;
      }
      const owner = await macOwner();
      const base = await this.hostBase.stored();
      if (!base) throw new Error('The stored host image is gone.');
      signal.throwIfAborted();
      const live = liveId(await startKiri(this.directory,
        localStartOptions(this.hostBase.files(base), this.userData, next, launch.password, owner, this.dev)));
      launch.id = live.id;
      this.image = live.image;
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

  /**
   * Whether Kiri says the running host's container runs (the menu bar's check); undefined when no host runs or Kiri
   * does not answer.
   */
  async probe(): Promise<boolean | undefined> {
    const launch = this.launch;
    const id = launch?.id;
    const runtime = launch?.runtime;
    if (!id || !runtime) return undefined;
    try {
      const running = await docker(runtime, ['container', 'inspect', '--format', '{{.State.Running}}', id], undefined, 10_000);
      return running === 'true' ? true : running === 'false' ? false : undefined;
    } catch { return undefined; }
  }

  /** Saves the page's limits (null: the defaults) in userData; they apply when the bundled engine next starts. */
  saveResources(value: unknown) {
    return saveResources(this.userData, value);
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

  /**
   * 设置 › 主机 › 此主机 ›「升级镜像」 on this Mac (MACSPLIT, dev.31; the page asked first): the channel's arm64 base
   * replaces the stored one (host-base.ts: download, resume, sha256), then the host restarts on it through start.mjs, a
   * trial: an image that fails the health gate gives way to the previous one ('rolled-back'). Busy like an update (no
   * start, update, export, restart or stop meanwhile); quitting cancels the download, never the restart.
   */
  upgradeImage(phase: Phase): Promise<UpdateResult> {
    const launch = this.launch;
    if (launch?.export) return Promise.resolve({ status: 'failed', message: '正在导出数据，请在导出完成后再升级镜像。' });
    if (!launch?.id || !launch.runtime || launch.closing || launch.update || launch.restart) return Promise.resolve(cancelled);
    const update: Update = { controller: new AbortController(), switching: false };
    launch.update = update;
    return update.done = this.runImageUpgrade(launch, launch.id, launch.runtime, update, phase).finally(() => {
      launch.update = undefined;
    });
  }

  private async runImageUpgrade(launch: Launch, id: string, runtime: Runtime, update: Update, phase: Phase): Promise<UpdateResult> {
    const signal = update.controller.signal;
    let base: BaseManifest;
    try {
      phase({ step: 'checking', text: '正在检查本机镜像…' });
      const [stored, offer] = await Promise.all([this.hostBase.stored(), this.hostBase.latest()]);
      if (stored?.imageId === offer.base.imageId) {
        // Already on it, or it ran and start.mjs went back to the previous image (held back until another one comes).
        return this.image === 'reverted' || this.image === 'held'
          ? { status: 'failed', message: WORKSTATION_COPY.localImage.held.detail } : { status: 'unchanged', message: '本机镜像已是最新。' };
      }
      // Forward only: after a channel switch an image that is not newer waits for the channel to catch up.
      if (stored && !newerRelease(offer.base.version, stored.version)) {
        return { status: 'unchanged', message: WORKSTATION_COPY.image.notNewer(offer.base.version, stored.version) };
      }
      let shown = 0;
      base = await this.hostBase.install(offer, { signal, progress: progress => {
        const now = Date.now();
        if (now - shown < 250 && progress.received < progress.total) return;
        shown = now;
        phase({ step: 'downloading', text: `${downloadText(progress)}…` });
      } });
    } catch (error) {
      if (signal.aborted) return cancelled;
      return { status: 'failed', message: error instanceof HostBaseError ? error.message : '无法升级本机镜像，请检查网络后重试。' };
    }
    // The stored base is the new one now: whatever happens below, the next start runs it (on trial).
    update.switching = true;
    phase({ step: 'installing', text: `正在用新镜像 ${base.version} 重启本机，服务会短暂中断…` });
    try {
      await verifyContext(runtime);
      await docker(runtime, stopArgs(id), undefined, STOP_TIMEOUT_MS);
    } catch {
      return { status: 'failed', message: `无法停止本机：新镜像 ${base.version} 已下载，下次启动本机时换用。` };
    }
    launch.id = undefined;
    try {
      const owner = await macOwner();
      const live = liveId(await startKiri(this.directory,
        localStartOptions(this.hostBase.files(base), this.userData, runtime, launch.password, owner, this.dev)));
      launch.id = live.id;
      this.image = live.image;
    } catch {
      return { status: 'recovery-required', message: '本机换用新镜像后没能启动，请重新打开本机。' };
    }
    if (this.image === 'reverted') return { status: 'rolled-back', message: WORKSTATION_COPY.image.localRolledBack };
    return { status: 'switched', message: WORKSTATION_COPY.image.localDone(base.version) };
  }

  private async runUpdate(launch: Launch, id: string, runtime: Runtime, update: Update,
    confirm: ConfirmUpdate, phase: Phase): Promise<UpdateResult> {
    const signal = update.controller.signal;
    try {
      phase({ step: 'checking', text: '正在检查本机更新…' });
      await verifyContext(runtime, signal);
      const check = await docker(runtime, ['exec', id, bundlePath, 'check'], signal);
      signal.throwIfAborted();
      const { current, latest, upgradable } = JSON.parse(check);
      if (!bundleVersion(current) || !bundleVersion(latest) || typeof upgradable !== 'boolean' || (upgradable && current === latest)) {
        throw new Error('Invalid Bundle check result.');
      }
      if (!upgradable) return { status: 'unchanged', message: '当前没有可用的本机更新。' };
      if (!await confirm(latest, signal) || signal.aborted) return cancelled;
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

  /**
   * The Finder folder of workspace `name` (null: the workspace root) in Kiri's read-only ~/Kiri mount of the running
   * container under `home`; undefined when it is not there.
   */
  async workspaceFolder(home: string, name: string | null): Promise<string | undefined> {
    const launch = this.launch;
    if (!launch?.id || !launch.runtime || launch.closing) return undefined;
    return workspaceFolder(home, name);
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
      return exportVolumes({ docker: kiriDocker(runtime.dockerPath, childEnv()), id, folder, home, phase, signal });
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
    // Wait for the updater's result before stopping the owned container: an
    // unconfirmed update leaves it running for recovery (launch.id cleared).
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
