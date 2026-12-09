// station.ts — the engine host (Go daemon.Host + the assembly half of daemon.Main): the Host file set, the data-dir
// layout gate, the Python interpreter, every Cell's config and engine (the default Cell is the baseline: its failure
// refuses the start; a named Cell that cannot load is isolated), the Router with every lane's rows, the Cell
// registry, and Run's order: the data-dir guard, the served-layout stamp, the Cells (default first), the socket.
// Go: internal/polyforge/daemon/{main.go Main, cells.go NewHost/build/assembleNamed/Run/startCell/Shutdown/
// shutdownCells/liveCellTargets}. (polyforge#286 dev.29 E6)

import { mkdir, stat, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  DefaultProfile,
  HostSet,
  deployEnvFileName,
  loadCellFile,
  loadFileConfig,
  resolveContainerEngine,
  validateMappingForDaemon,
  type CellConfig as FileCellConfig,
  type Config as FileConfig,
  type Plan,
} from '@polyforge/pf-core/config';
import { AcceptedWorkMarker, MigrationDirName, cellDir, checkLayout, initLayout } from '@polyforge/pf-core/layout';
import { CELLS_ROUTES, CellRegistry, cellStarted, machineIDConflict, registerCells, reinstallCell } from '../cells/index.ts';
import { ANALYSIS_ROUTES, registerAnalysis } from '../analysis/index.ts';
import { JOBS_ROUTES, registerJobs } from '../jobs/index.ts';
import { ENVS_ROUTES, deployForStep, recoverDeploys, registerEnvs, type EnvsContext } from '../envs/index.ts';
import { HostSlots, VerifyQueue } from '../resources/index.ts';
import { Router, type Cell, type RoutePattern } from '../routes/index.ts';
import { listenStation, type StationServer } from '../server/index.ts';
import { STEP_ROUTES, registerStep } from '../step/index.ts';
import { WATCH_ROUTES, registerWatch } from '../watch/index.ts';
import { Slots } from '@polyforge/pf-engine/task';
import { TokenRegistry } from '@polyforge/pf-engine/token';
import { defaultMaxConcurrentJobs, probePython, resolvePython } from '@polyforge/pf-core/config';
import { lookPath } from '@polyforge/pf-core/exec';
import { CellEngine, NeedsOperatorError, wipLimitMs, type HostServices } from './cell.ts';
import { cellConfig, flagPinned, type CellBase, type CellConfig } from './cellconfig.ts';
import { acquireDataDirLock, type DataDirLock } from './datalock.ts';
import { officialDevChannelHub, verifyPinnedLogin } from './dev-channel-login.ts';
import { InstalledLanesDir, isFactorySource, syncInstalled } from '@polyforge/pf-core/workflow';
import { ENGINE_EXIT, EngineRefusal, type EngineHost, type EngineOptions } from './host.ts';
import type { EngineLaunch } from './launch.ts';
import { ENGINE_ROUTES, UpgradeDrain, type HarnessProvider, type HostView } from './status.ts';
import { PULL_ROUTES } from './pull.ts';

/**
 * Every row the station serves: the modules' tables in registration order (Station#register attaches each with its
 * module's dependencies). The route set's one declaration; test/engine/routes.test.ts pins it.
 */
export const STATION_ROUTES: readonly RoutePattern[] = Object.freeze([...CELLS_ROUTES, ...JOBS_ROUTES, ...WATCH_ROUTES, ...STEP_ROUTES, ...ANALYSIS_ROUTES, ...PULL_ROUTES, ...ENVS_ROUTES, ...ENGINE_ROUTES]);

/** Go cellStartBound: how long the Host waits for one Cell to reach its serving point. */
export const cellStartBoundMs = 60_000;

/** Go DefaultConfigPath over the injected environment: $XDG_CONFIG_HOME (absolute only) or <home>/.config. */
function defaultConfigPath(env: EngineOptions['env'], home: string): string {
  const x = env['XDG_CONFIG_HOME'] ?? '';
  const base = isAbsolute(x) ? x : join(home, '.config');
  return join(base, 'polyforge', 'cli.toml');
}

/** Go cli.DataDir over the injected environment: $POLYFORGE_DATA_DIR, else <home>/.local/share/polyforge. */
/**
 * installedLanes: the workflows dir the engine runs. A Bundle's (a factory source) is brought into the host's installed
 * lanes under dataDir first and the engine runs those; any other (a development checkout) runs as it is. A start
 * whose installed lanes cannot be written is refused; the next start tries again.
 */
function installedLanes(workflowsDir: string, dataDir: string): string {
  if (!isFactorySource(workflowsDir)) return workflowsDir;
  const local = join(dataDir, InstalledLanesDir);
  try {
    syncInstalled(workflowsDir, local);
  } catch (err) {
    throw new EngineRefusal(`the installed lanes ${local} were not brought up to the release's ${workflowsDir}: ${(err as Error).message}`, ENGINE_EXIT.FAILURE, { cause: err });
  }
  return local;
}

function defaultDataDir(env: EngineOptions['env'], home: string): string {
  const d = env['POLYFORGE_DATA_DIR'] ?? '';
  return d !== '' ? d : join(home, '.local', 'share', 'polyforge');
}

/** Go retiredEnvWarnings: a retired harness variable set to a value differing from what the station resolved. */
function retiredEnvWarnings(env: EngineOptions['env'], harnessRoot: string, dataDir: string, operatorAgentDir: string, home: string): string[] {
  const out: string[] = [];
  const clean = (p: string): string => resolve('/', p).replace(/\/+$/, '') || '/';
  for (const v of [
    { env: 'POLYFORGE_HARNESS_ROOT', key: 'harness_root', resolved: harnessRoot !== '' ? harnessRoot : dataDir },
    { env: 'POLYFORGE_OPERATOR_AGENT_DIR', key: 'operator_agent_dir', resolved: operatorAgentDir !== '' ? operatorAgentDir : join(home, '.pi', 'agent') },
  ]) {
    const val = env[v.env] ?? '';
    if (val === '' || clean(val) === clean(v.resolved)) continue;
    out.push(`${v.env}=${val} is set but no longer read (decision 2026-10-16 G2); the daemon uses ${v.resolved} — if the harness state lives at ${val}, set [daemon] ${v.key} = ${JSON.stringify(val)} in cli.toml and restart the daemon`);
  }
  return out;
}

/** Go stampServedLayout: on a migrated data dir, close the cell-layout rollback window before any Cell writes. */
async function stampServedLayout(dataDir: string, now: Date): Promise<void> {
  try {
    await stat(join(dataDir, MigrationDirName));
  } catch {
    return; // no migration ran on this data dir: no window to close
  }
  const path = join(cellDir(dataDir, DefaultProfile), AcceptedWorkMarker);
  try {
    await stat(path);
    return;
  } catch {
    // not stamped yet
  }
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o755 });
    await writeFile(path, now.toISOString().replace(/\.\d+Z$/, 'Z') + '\n', { mode: 0o644 });
  } catch (err) {
    throw new Error(`close the cell-layout rollback window (${path}): ${(err as Error).message}`);
  }
}

/** One registry entry's Cell as its engine (the Router's Cell objects are CellEngines). */
function engineOf(cell: unknown): CellEngine {
  if (!(cell instanceof CellEngine)) throw new Error('the station routed a request to an object that is not one of its Cells');
  return cell;
}

/** The assembled station (Go Host). */
class Station implements EngineHost {
  readonly router: Router;
  readonly socket: string;
  readonly dataDir: string;
  readonly done: Promise<number>;
  readonly #opts: EngineOptions;
  readonly #set: HostSet;
  readonly #registry: CellRegistry;
  readonly #tokens = new TokenRegistry();
  readonly #hostSlots: HostSlots;
  readonly #taskSlots = new Slots();
  readonly #admission: VerifyQueue;
  readonly #drain = new UpgradeDrain();
  readonly #harnesses: HarnessProvider;
  readonly #build: (profile: string, file: FileConfig) => Promise<CellConfig>;
  readonly #python: string;
  readonly #pfDir: string;
  #server: StationServer | null = null;
  #lock: DataDirLock | null = null;
  #shutdown: Promise<void> | null = null;
  #doneResolve!: (code: number) => void;
  #started = false;

  constructor(opts: EngineOptions, set: HostSet, socket: string, dataDir: string, python: string, pfDir: string, build: (profile: string, file: FileConfig) => Promise<CellConfig>, maxConcurrent: number) {
    this.#opts = opts;
    this.#set = set;
    this.socket = socket;
    this.dataDir = dataDir;
    this.#python = python;
    this.#pfDir = pfDir;
    this.#build = build;
    this.#harnesses = opts.harnesses ?? null;
    this.done = new Promise((res) => (this.#doneResolve = res));
    this.#hostSlots = new HostSlots(maxConcurrent > 0 ? maxConcurrent : defaultMaxConcurrentJobs(), () => this.#serving().map((c) => c.slotCell()));
    this.#taskSlots.setMax(set.host.daemon.maxConcurrentTasks);
    this.#admission = new VerifyQueue(set.host.daemon.maxConcurrentBars, set.host.daemon.barLoadThreshold, { now: () => this.#now() });
    this.#registry = new CellRegistry({
      hostPath: set.hostPath,
      configDir: set.dir,
      dataDir,
      coreOf: (cell) => engineOf(cell).core,
      lifecycle: {
        assemble: (c) => this.#assembleNamed(c),
        start: (cell) => this.#startCell(engineOf(cell)),
        stop: (cell, cause) => engineOf(cell).shutdown(cause),
      },
    });
    this.router = new Router({ cells: this.#registry });
    this.#register();
  }

  verifyDevChannelLogin(profile: string, signal: AbortSignal): Promise<boolean> {
    return verifyPinnedLogin(officialDevChannelHub, () => {
      if (this.#shutdown !== null) return;
      const entry = this.#registry.entry(profile);
      return entry?.cell && !entry.removed ? engineOf(entry.cell).hub : undefined;
    }, signal);
  }

  #now(): Date {
    return this.#opts.now?.() ?? new Date();
  }

  /** Every module's rows on the one Router (STATION_ROUTES, in its order). */
  #register(): void {
    const r = this.router;
    registerCells(r, { registry: this.#registry });
    registerJobs(r, { cell: (c) => engineOf(c).jobsCell, now: () => this.#now() });
    registerWatch(r, { cell: (c) => engineOf(c).jobsCell, now: () => this.#now() });
    registerStep(r, {
      cell: (c) => {
        const sc = engineOf(c).stepCell;
        return { ...sc, envDeploy: (req) => deployForStep(this.#envsContext(c), req) };
      },
      tokens: this.#tokens,
      now: () => this.#now(),
    });
    registerAnalysis(r, { face: (c) => engineOf(c).analysis });
    for (const row of PULL_ROUTES) r.registerRoute(row.method, row.path, row.scope, row.handler({ pull: (c, project) => engineOf(c).pullOnce(project) }));
    registerEnvs(r, { context: (c) => this.#envsContext(c) });
    const view = this.#view();
    for (const row of ENGINE_ROUTES) r.registerRoute(row.method, row.path, row.scope, row.handler(view));
  }

  /** What a Cell's environment deploys read (the routes behind `pf ops envs` and a step's env.deploy). */
  #envsContext(c: unknown): EnvsContext {
    const e = engineOf(c);
    return {
      dataDir: this.dataDir,
      configDir: this.#set.dir,
      hub: e.hub,
      projects: () => {
        try {
          return e.plan().projects();
        } catch {
          return [];
        }
      },
      machineID: () => e.cfg.machineID,
      env: this.#opts.env,
      log: (line: string) => this.#opts.log(line),
      now: () => this.#now(),
    };
  }

  #view(): HostView {
    return {
      registry: this.#registry,
      cellOf: (c) => engineOf(c),
      hostSlots: this.#hostSlots,
      taskSlots: this.#taskSlots,
      drain: this.#drain,
      harnesses: this.#harnesses,
    };
  }

  /** Go servingDaemons: the serving Cells in registry order. */
  #serving(): CellEngine[] {
    return this.#registry.serving().map(engineOf);
  }

  /** What every Cell reads off the Host. */
  services(): HostServices {
    return {
      socketPath: this.socket,
      tokens: this.#tokens,
      hostSlots: this.#hostSlots,
      taskSlots: this.#taskSlots,
      admission: this.#admission,
      upgradeDrainRefusal: () => this.#drain.refusal(),
      defaultLive: () => {
        const e = this.#registry.entry(DefaultProfile);
        return e === undefined || e.cell === null ? null : engineOf(e.cell).live;
      },
      cellTargets: () => {
        const out = [];
        for (const e of this.#registry.sorted()) {
          if (e.cell === null || e.removed) continue;
          out.push({ profile: e.profile, server: engineOf(e.cell).cfg.server, deployEnv: join(dirname(e.file), deployEnvFileName(e.profile)) });
        }
        return out;
      },
      reinstallCell: (profile: string, cause: string) => {
        setImmediate(() => {
          if (this.#shutdown !== null) return; // the station is going down: the next start runs on the new address
          reinstallCell(this.#registry, profile, cause).then(
            () => this.#opts.log(`daemon: Cell ${profile} restarted: ${cause}`),
            (err: unknown) => this.#opts.log(`daemon: Cell ${profile} restart (${cause}): ${(err as Error).message}`),
          );
        });
      },
      crossCellConflict: (profile: string, proposed: Plan) => this.#registry.mappingConflict(profile, proposed),
      loadFile: (profile: string) => {
        const host = loadFileConfig(this.#set.hostPath);
        return profile === DefaultProfile ? host : loadCellFile(host, this.#registry.cellPath(profile));
      },
      env: this.#opts.env,
      piEnv: () => this.#opts.piEnv?.() ?? {},
      pfDir: this.#pfDir,
      dataDir: this.dataDir,
      log: (line: string) => this.#opts.log(line),
      now: () => this.#now(),
    };
  }

  /** Go NewHost's Cell assembly: the default Cell (its failure refuses the start), then every named Cell. */
  async assembleCells(): Promise<void> {
    let def: CellEngine;
    try {
      def = await CellEngine.assemble(await this.#build(DefaultProfile, this.#set.host), this.services(), this.#python);
    } catch (err) {
      throw new EngineRefusal(`default Cell (${this.#set.hostPath}): ${(err as Error).message}`, ENGINE_EXIT.NEEDS_OPERATOR, { cause: err });
    }
    this.#registry.install({ profile: DefaultProfile, file: this.#set.hostPath, cell: def, invalid: '', removed: false });
    for (const c of this.#set.cells) {
      try {
        const cell = c.invalid !== '' ? null : await this.#assembleNamed(c);
        this.#registry.install({ profile: c.profile, file: c.path, cell, invalid: c.invalid, removed: false });
      } catch (err) {
        this.#registry.install({ profile: c.profile, file: c.path, cell: null, invalid: `load failure: ${(err as Error).message}`, removed: false });
      }
    }
    // a machine id names one Cell: a named Cell sharing one with another Cell is invalid
    const byID = new Map<string, string[]>();
    for (const e of this.#registry.sorted()) {
      if (e.cell === null) continue;
      const id = engineOf(e.cell).cfg.machineID;
      byID.set(id, [...(byID.get(id) ?? []), e.profile]);
    }
    for (const [id, ps] of byID) {
      if (ps.length < 2) continue;
      ps.sort();
      for (const p of ps) {
        if (p === DefaultProfile) continue;
        const e = this.#registry.entry(p)!;
        this.#registry.install({ ...e, cell: null, invalid: machineIDConflict(p, id, ps) });
      }
    }
  }

  /** Go assembleNamed's build + New for a named Cell valid on its own (rejects with the load failure). */
  async #assembleNamed(c: FileCellConfig): Promise<Cell> {
    if (c.cfg === null) throw new Error(c.invalid || 'the Cell file did not load');
    return CellEngine.assemble(await this.#build(c.profile, c.cfg), this.services(), this.#python);
  }

  /** Go startCell: run the Cell to its serving point within the bound; a Cell that ends first is isolated. */
  async #startCell(c: CellEngine): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<'bound'>((r) => (timer = setTimeout(() => r('bound'), cellStartBoundMs)));
    try {
      const won = await Promise.race([c.run().then(() => 'ran' as const), bound]);
      if (won === 'bound') {
        void c.shutdown('Cell start exceeded its bound');
        throw new Error(`Cell ${c.profile} did not start within ${cellStartBoundMs / 1000}s`);
      }
    } finally {
      clearTimeout(timer);
    }
    await cellStarted(c.core);
  }

  /** Go Host.Run up to serving: the data-dir guard, the served-layout stamp, the Cells (default first), the socket. */
  async start(): Promise<void> {
    if (this.#started) throw new Error('the station was started already');
    this.#started = true;
    const log = this.#opts.log;
    try {
      this.#lock = await acquireDataDirLock(this.dataDir, this.#opts.env);
    } catch (err) {
      throw new EngineRefusal((err as Error).message, ENGINE_EXIT.FAILURE, { cause: err });
    }
    await recoverDeploys(this.dataDir, this.#now(), log).catch((err: unknown) => log(`station: the interrupted environment deploys were not recovered: ${(err as Error).message}`));
    try {
      await stampServedLayout(this.dataDir, this.#now());
      for (const e of this.#registry.sorted()) {
        if (e.cell === null) continue;
        const c = engineOf(e.cell);
        try {
          await this.#startCell(c);
        } catch (err) {
          if (e.profile === DefaultProfile) throw err;
          log(`daemon: Cell ${e.profile} isolated: ${(err as Error).message}`);
          this.#registry.install({ ...e, cell: null, invalid: `load failure: ${(err as Error).message}` });
        }
      }
      // a shutdown that arrived while the Cells started (a signal during startup) leaves nothing to serve
      if (this.#shutdown !== null) throw new EngineRefusal('the station shut down during its startup', ENGINE_EXIT.OK);
      this.#server = await listenStation({ socket: this.socket, router: this.router, tokens: this.#tokens });
    } catch (err) {
      await this.#shutdownCells('default Cell start failure or socket refused');
      await this.#lock.release();
      const refusal = err instanceof EngineRefusal ? err : new EngineRefusal((err as Error).message, err instanceof NeedsOperatorError ? ENGINE_EXIT.NEEDS_OPERATOR : ENGINE_EXIT.FAILURE, { cause: err });
      this.#doneResolve(refusal.exitCode);
      throw refusal;
    }
    log(`daemon: Host serving ${this.#serving().length} Cell(s) on ${this.socket}`);
  }

  /** Go shutdownCells: every live Cell's shutdown in parallel, each bounded. */
  async #shutdownCells(cause: string): Promise<void> {
    await Promise.all(this.#serving().map(async (c) => {
      const t = new Promise((r) => setTimeout(r, wipLimitMs + 10_000).unref());
      await Promise.race([c.shutdown(cause), t]);
    }));
  }

  shutdown(cause: string): Promise<void> {
    this.#shutdown ??= this.#runShutdown(cause);
    return this.#shutdown;
  }

  async #runShutdown(cause: string): Promise<void> {
    this.#opts.log(`daemon: Host shutdown: cause=${cause}`);
    await this.#shutdownCells(cause);
    await this.#server?.close().catch(() => {});
    const timedOut = this.#serving().filter((c) => c.drainTimedOut);
    if (this.#lock !== null) {
      const lock = this.#lock;
      if (timedOut.length === 0) await lock.release();
      else void Promise.all(timedOut.map((c) => c.drainForever())).then(() => lock.release());
    }
    this.#doneResolve(ENGINE_EXIT.OK);
  }
}

/** Go daemon.Main's assembly half, up to NewHost (see createEngine). */
export async function assembleStation(launch: EngineLaunch, opts: EngineOptions): Promise<EngineHost> {
  const env = opts.env;
  const cfgPath = launch.config !== '' ? resolve(opts.cwd, launch.config) : defaultConfigPath(env, opts.home);
  let set: HostSet;
  try {
    set = HostSet.load(cfgPath);
  } catch (err) {
    throw new EngineRefusal((err as Error).message, ENGINE_EXIT.NEEDS_OPERATOR, { cause: err });
  }
  const host = set.host;
  let python: string;
  try {
    python = (await resolvePython(host.daemon.python, (name) => lookPath(name, env['PATH'] ?? ''), probePython(env))).path;
  } catch (err) {
    throw new EngineRefusal(`${(err as Error).message} (config ${set.hostPath})`, ENGINE_EXIT.NEEDS_OPERATOR, { cause: err });
  }
  let socket = launch.socket;
  if (socket === '') socket = (env['PF_DAEMON_SOCKET'] ?? '') !== '' ? env['PF_DAEMON_SOCKET']! : host.daemonSocket;
  socket = resolve(opts.cwd, socket);
  try {
    validateMappingForDaemon(host);
  } catch (err) {
    throw new EngineRefusal(`${(err as Error).message} (config ${set.hostPath}; the daemon places capsules at <workspace>/capsules/<project>-<seq> per the claim's project, and \`pf doctor\` checks the mapping)`, ENGINE_EXIT.NEEDS_OPERATOR, { cause: err });
  }
  const dataDir = resolve(opts.cwd, launch.dataDir !== '' ? launch.dataDir : defaultDataDir(env, opts.home));
  try {
    const { fresh } = checkLayout(dataDir);
    if (fresh) initLayout(dataDir);
  } catch (err) {
    throw new EngineRefusal((err as Error).message, ENGINE_EXIT.NEEDS_OPERATOR, { cause: err });
  }
  const displayName = launch.displayName !== '' ? launch.displayName : hostname();
  const workflowsDir = installedLanes(resolve(opts.cwd, launch.workflowsDir !== '' ? launch.workflowsDir : 'workflows'), dataDir);
  // the Host-only [daemon] knobs: an explicit flag (tests/dev) beats the table
  const set_ = launch.set;
  const ms = (ns: bigint): number => Number(ns / 1_000_000n);
  const stepTimeoutMs = !set_.has('step-timeout') && host.daemon.stepTimeout !== 0n ? ms(host.daemon.stepTimeout) : launch.stepTimeoutMs;
  const stallWindowMs = !set_.has('stall-window') && host.daemon.stallWindow !== 0n ? ms(host.daemon.stallWindow) : launch.stallWindowMs;
  const harnessRoot = !set_.has('harness-root') && host.daemon.harnessRoot !== '' ? host.daemon.harnessRoot : launch.harnessRoot;
  const operatorAgentDir = !set_.has('operator-agent-dir') && host.daemon.operatorAgentDir !== '' ? host.daemon.operatorAgentDir : launch.operatorAgentDir;
  const maxConcurrent = !set_.has('max-concurrent-jobs') && host.daemon.maxConcurrentJobs > 0 ? host.daemon.maxConcurrentJobs : launch.maxConcurrentJobs;
  const envWarnings = retiredEnvWarnings(env, harnessRoot, dataDir, operatorAgentDir, opts.home);
  for (const w of envWarnings) opts.log(`pf daemon: WARNING: ${w}`);
  const base: CellBase = {
    displayName,
    socketPath: socket,
    flagPinned: flagPinned(launch.set),
    workflowsDir,
    piBin: launch.piBin,
    operatorAgentDir,
    operatorAgentDirExplicit: operatorAgentDir !== '',
    python,
    containerEngine: resolveContainerEngine(host.daemon.containerEngine),
    maxConcurrent: maxConcurrent > 0 ? maxConcurrent : defaultMaxConcurrentJobs(),
    recallTopK: launch.recallTopK,
    heartbeatEveryMs: launch.heartbeatEveryMs,
    launcher: launch.launcher,
    envWarnings,
    supervision: {
      silenceWindowMs: launch.silenceWindowMs,
      toolWindowMs: launch.toolWindowMs,
      stepTimeoutMs,
      stallWindowMs,
      modelErrorGraceMs: launch.modelErrorGraceMs,
      revalidateEveryMs: launch.revalidateEveryMs,
    },
  };
  const build = (profile: string, file: FileConfig): Promise<CellConfig> =>
    cellConfig(base, {
      profile,
      file,
      hostRoot: dataDir,
      configPath: profile === DefaultProfile ? set.hostPath : set.cellPath(profile),
      harnessRoot,
      gitRemoteBase: launch.gitRemoteBase,
      flagServer: launch.server,
      flagAPIKey: launch.apiKey,
      flagMachineID: launch.machineId,
      flagClaudeBin: launch.claudeBin,
      flagStepTimeout: set_.has('step-timeout'),
      flagStallWindow: set_.has('stall-window'),
      flagHeartbeat: set_.has('heartbeat-every'),
    });
  // the directory of the pf a step calls (Go selfDir: the daemon WAS pf; the station is not): `pf` on its PATH, the
  // link itself (never its target: a linked pf under test stays <bin>/pf)
  const pf = await lookPath('pf', env['PATH'] ?? '');
  const pfDir = pf !== null ? dirname(pf) : '';
  await mkdir(dataDir, { recursive: true, mode: 0o755 });
  const st = new Station(opts, set, socket, dataDir, python, pfDir, build, maxConcurrent);
  await st.assembleCells();
  return st;
}
