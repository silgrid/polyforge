import { mkdir, stat, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  DefaultProfile, deployEnvFileName, type Plan, HostSet, loadHubFile, loadFileConfig, resolveContainerEngine, validateMappingForDaemon,
  type HubConfig as FileHubConfig, type Config as FileConfig,
} from '@polyforge/settings';
import { AcceptedWorkMarker, MigrationDirName, hubDir, checkLayout, initLayout } from '@polyforge/workspace';
import { HUBS_ROUTES, HubRegistry, hubStarted, machineIDConflict, reinstallHub, WorkItemsCreatePath } from '@polyforge/hub/host';
import { checkButlerReady } from '../../../pf/src/verbs/file/butler.ts';
import { PfError } from '@polyforge/kernel';
import { CreateWorkItemRequest } from '@polyforge/hub';
import { ANALYSIS_ROUTES, registerAnalysis, ENVS_ROUTES, deployForStep, recoverDeploys, registerEnvs, type EnvsContext } from '@polyforge/execution';
import { TaskSlots } from '@polyforge/session/service';
import { connect, activity, type Connection } from './connect.ts';
import { executionRoutes } from './routes.ts';
import type { StationServices } from '../services.ts';
import { Router } from '@polyforge/identity';
import { stampSessionWriter } from '@polyforge/execution';
import { httpTransport } from './hub-transport.ts';
import { decode, wistatus, type Hub, type RoutePattern, type RouteRequest } from '@polyforge/contract/host';
import { listenStation, type StationServer } from '../faces/socket.ts';
import { TokenRegistry } from '@polyforge/identity';
import { defaultMaxConcurrentJobs } from '@polyforge/settings';
import { HubEngine, NeedsOperatorError, type HostServices } from '@polyforge/hub/host';
import { hubConfig, flagPinned, type HubBase, type HubConfig } from '@polyforge/hub/host';
import { acquireDataDirLock, type DataDirLock } from './datalock.ts';
import { ENGINE_EXIT, EngineRefusal, type EngineHost, type EngineOptions } from './host.ts';
import type { EngineLaunch } from './launch.ts';
import { ENGINE_ROUTES, type HarnessProvider, type HostView } from './status.ts';

/**
 * Every row the station serves: the modules' tables in registration order (Station#register attaches each with its
 * module's dependencies). The route set's one declaration; test/engine/routes.test.ts pins it.
 */
export const STATION_ROUTES: readonly RoutePattern[] = Object.freeze([...HUBS_ROUTES, ...ANALYSIS_ROUTES, ...executionRoutes, ...ENVS_ROUTES, ...ENGINE_ROUTES]);

/** Go cellStartBound: how long the Host waits for one Cell to reach its serving point. */
export const hubStartBoundMs = 60_000;

/** Go DefaultConfigPath over the injected environment: $XDG_CONFIG_HOME (absolute only) or <home>/.config. */
function defaultConfigPath(env: EngineOptions['env'], home: string): string {
  const x = env['XDG_CONFIG_HOME'] ?? '';
  const base = isAbsolute(x) ? x : join(home, '.config');
  return join(base, 'polyforge', 'cli.toml');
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
  const path = join(hubDir(dataDir, DefaultProfile), AcceptedWorkMarker);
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
function engineOf(hub: unknown): HubEngine {
  if (!(hub instanceof HubEngine)) throw new Error('the station routed a request to an object that is not one of its Cells');
  return hub;
}

/** The assembled station (Go Host). */
class Station implements EngineHost {
  readonly router: Router;
  readonly socket: string;
  readonly dataDir: string;
  readonly done: Promise<number>;
  readonly #opts: EngineOptions;
  readonly #set: HostSet;
  readonly #registry: HubRegistry;
  readonly #tokens = new TokenRegistry();
  readonly #services: StationServices;
  readonly #connections = new Map<string, Connection>();
  readonly #taskSlots: TaskSlots;
  readonly #harnesses: HarnessProvider;
  readonly #build: (profile: string, file: FileConfig) => Promise<HubConfig>;
  #server: StationServer | null = null;
  #lock: DataDirLock | null = null;
  #shutdown: Promise<void> | null = null;
  #doneResolve!: (code: number) => void;
  #started = false;

  constructor(opts: EngineOptions, set: HostSet, socket: string, dataDir: string, services: StationServices, build: (profile: string, file: FileConfig) => Promise<HubConfig>, maxConcurrent: number) {
    this.#opts = opts;
    this.#set = set;
    this.socket = socket;
    this.dataDir = dataDir;
    this.#services = services;
    this.#build = build;
    this.#harnesses = opts.harnesses ?? null;
    this.done = new Promise((res) => (this.#doneResolve = res));
    services.slots.setMax('job', maxConcurrent || defaultMaxConcurrentJobs());
    if (set.host.daemon.maxConcurrentBars > 0) services.slots.setMax('heavy', set.host.daemon.maxConcurrentBars);
    this.#taskSlots = new TaskSlots(services.slots);
    this.#taskSlots.setMax(set.host.daemon.maxConcurrentTasks);
    this.#registry = new HubRegistry({
      hostPath: set.hostPath,
      configDir: set.dir,
      dataDir,
      coreOf: (hub) => engineOf(hub).core,
      lifecycle: {
        assemble: (c) => this.#assembleNamed(c),
        start: (hub) => this.#startHub(engineOf(hub)),
        stop: (hub, cause) => this.#stopHub(engineOf(hub), cause),
      },
    });
    this.router = new Router({ hubs: this.#registry });
    this.#register();
  }

  #now(): Date {
    return this.#opts.now?.() ?? new Date();
  }

  /** Every module's rows on the one Router (STATION_ROUTES, in its order). */
  #register(): void {
    const r = this.router;
    for (const row of HUBS_ROUTES) {
      const serve = row.handler({ registry: this.#registry, stampSessionWriter });
      r.registerRoute(row.method, row.path, row.scope, async req => {
        if (req.method === 'POST' && '/' + req.params.path === WorkItemsCreatePath) await this.#checkCreate(req);
        return serve(req);
      });
    }
    registerAnalysis(r, { face: c => this.#connection(c).analysis });
    for (const row of executionRoutes) r.registerRoute(row.method, row.path, row.scope, row.handler({
      services: this.#services, connection: c => this.#connection(c),
    }));
    registerEnvs(r, { context: (c) => this.#envsContext(c) });
    const view = this.#view();
    for (const row of ENGINE_ROUTES) r.registerRoute(row.method, row.path, row.scope, row.handler(view));
  }

  // The proxy keeps its own signing and forwarding path. Only the station knows which machine holds the project token.
  async #checkCreate(req: RouteRequest) {
    const actor = req.identity;
    let input;
    try { input = decode(CreateWorkItemRequest, Buffer.from(req.body).toString()); }
    catch { throw new PfError('DAEMON-400', 'Invalid work item create body'); }
    if (actor.kind !== 'butler') {
      if (input?.source === wistatus.SourceButler || input?.status === wistatus.StatusReady) throw new PfError('DAEMON-403', 'Ready filing requires a project butler');
      return;
    }
    const { cell, project } = actor.claims;
    if (!project || input?.project !== project || input.source !== wistatus.SourceButler) throw new PfError('DAEMON-403', 'Expected the butler’s own project and source');
    const connection = this.#connection(this.#registry.resolve(cell));
    const row = connection.projects.rows.get(project);
    if (!row) throw new PfError('DAEMON-403', 'Project butler is not active');
    if (input.status !== wistatus.StatusReady) return;
    const lane = input.bundle_name ?? '';
    await checkButlerReady(connection.client, connection.machine, row.pair.workspace, project, lane, input.idempotency_key ?? '');
    await row.source.lanes.read(lane);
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
      hubOf: (c) => engineOf(c),
      slots: this.#services.slots,
      connection: c => this.#connection(c),
      taskSlots: this.#taskSlots,
      harnesses: this.#harnesses,
    };
  }

  /** Go servingDaemons: the serving Cells in registry order. */
  #serving(): HubEngine[] {
    return this.#registry.serving().map(engineOf);
  }

  /** What every Cell reads off the Host. */
  services(): HostServices {
    return {
      hubTransport: httpTransport,
      ports: profile => activity(this.#services, this.#taskSlots, () => this.#connections.get(profile)),
      defaultLive: () => {
        const e = this.#registry.entry(DefaultProfile);
        return e === undefined || e.hub === null ? null : engineOf(e.hub).live;
      },
      hubTargets: () => {
        const out = [];
        for (const e of this.#registry.sorted()) {
          if (e.hub === null || e.removed) continue;
          out.push({ profile: e.profile, server: engineOf(e.hub).cfg.server, deployEnv: join(dirname(e.file), deployEnvFileName(e.profile)) });
        }
        return out;
      },
      reinstallHub: (profile: string, cause: string) => {
        setImmediate(() => {
          if (this.#shutdown !== null) return; // the station is going down: the next start runs on the new address
          reinstallHub(this.#registry, profile, cause).then(
            () => this.#opts.log(`daemon: Cell ${profile} restarted: ${cause}`),
            (err: unknown) => this.#opts.log(`daemon: Cell ${profile} restart (${cause}): ${(err as Error).message}`),
          );
        });
      },
      crossHubConflict: (profile: string, proposed: Plan) => this.#registry.mappingConflict(profile, proposed),
      loadFile: (profile: string) => {
        const host = loadFileConfig(this.#set.hostPath);
        return profile === DefaultProfile ? host : loadHubFile(host, this.#registry.hubPath(profile));
      },
      env: this.#opts.env,
      log: (line: string) => this.#opts.log(line),
      now: () => this.#now(),
    };
  }

  /** Go NewHost's Cell assembly: the default Cell (its failure refuses the start), then every named Cell. */
  async assembleHubs(): Promise<void> {
    let def: HubEngine;
    try {
      def = await HubEngine.assemble(await this.#build(DefaultProfile, this.#set.host), this.services());
    } catch (err) {
      throw new EngineRefusal(`default Cell (${this.#set.hostPath}): ${(err as Error).message}`, ENGINE_EXIT.NEEDS_OPERATOR, { cause: err });
    }
    this.#registry.install({ profile: DefaultProfile, file: this.#set.hostPath, hub: def, invalid: '', removed: false });
    for (const c of this.#set.hubs) {
      try {
        const hub = c.invalid !== '' ? null : await this.#assembleNamed(c);
        this.#registry.install({ profile: c.profile, file: c.path, hub, invalid: c.invalid, removed: false });
      } catch (err) {
        this.#registry.install({ profile: c.profile, file: c.path, hub: null, invalid: `load failure: ${(err as Error).message}`, removed: false });
      }
    }
    // a machine id names one Cell: a named Cell sharing one with another Cell is invalid
    const byID = new Map<string, string[]>();
    for (const e of this.#registry.sorted()) {
      if (e.hub === null) continue;
      const id = engineOf(e.hub).cfg.machineID;
      byID.set(id, [...(byID.get(id) ?? []), e.profile]);
    }
    for (const [id, ps] of byID) {
      if (ps.length < 2) continue;
      ps.sort();
      for (const p of ps) {
        if (p === DefaultProfile) continue;
        const e = this.#registry.entry(p)!;
        this.#registry.install({ ...e, hub: null, invalid: machineIDConflict(p, id, ps) });
      }
    }
  }

  /** Go assembleNamed's build + New for a named Cell valid on its own (rejects with the load failure). */
  async #assembleNamed(c: FileHubConfig): Promise<Hub> {
    if (c.cfg === null) throw new Error(c.invalid || 'the Cell file did not load');
    return HubEngine.assemble(await this.#build(c.profile, c.cfg), this.services());
  }

  #connection(hub: unknown): Connection {
    const engine = engineOf(hub);
    const c = this.#connections.get(engine.profile);
    if (!engine.ready() || !c || this.#shutdown) throw new EngineRefusal('Connection is not ready');
    return c;
  }

  async #stopHub(c: HubEngine, cause: string) {
    const connection = this.#connections.get(c.profile);
    this.#services.hubs.delete(c.profile);
    this.#connections.delete(c.profile);
    await Promise.all([connection?.stop(), c.shutdown(cause)]);
  }

  async #startHub(c: HubEngine): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<'bound'>((r) => (timer = setTimeout(() => r('bound'), hubStartBoundMs)));
    try {
      const running = c.run(async () => {
        const connection = connect(c, this.#services, this.#tokens, this.#taskSlots, this.#opts,
          req => deployForStep(this.#envsContext(c), req));
        this.#connections.set(c.profile, connection);
        try { await connection.recover(); }
        catch (error) { throw new EngineRefusal(`restart reconciliation failed: ${(error as Error).message}`); }
      });
      const won = await Promise.race([running.then(() => 'ran' as const), bound]);
      if (won === 'bound') {
        throw new Error(`Cell ${c.profile} did not start within ${hubStartBoundMs / 1000}s`);
      }
      await hubStarted(c.core);
      const connection = this.#connection(c);
      this.#services.hubs.set(c.profile, connection);
      await connection.reconcile();
    } catch (error) {
      await this.#stopHub(c, 'connection startup failed');
      throw error;
    } finally { clearTimeout(timer); }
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
      if (this.#opts.hostPausedOnStart?.()) this.#services.slots.pause();
      for (const e of this.#registry.sorted()) {
        if (e.hub === null) continue;
        const c = engineOf(e.hub);
        try {
          await this.#startHub(c);
        } catch (err) {
          if (e.profile === DefaultProfile) throw err;
          log(`daemon: Cell ${e.profile} isolated: ${(err as Error).message}`);
          this.#registry.install({ ...e, hub: null, invalid: `load failure: ${(err as Error).message}` });
        }
      }
      // a shutdown that arrived while the Cells started (a signal during startup) leaves nothing to serve
      if (this.#shutdown !== null) throw new EngineRefusal('the station shut down during its startup', ENGINE_EXIT.OK);
      this.#server = await listenStation({ socket: this.socket, router: this.router, tokens: this.#tokens });
    } catch (err) {
      await this.#shutdownHubs('default Cell start failure or socket refused');
      await this.#lock.release();
      const refusal = err instanceof EngineRefusal ? err : new EngineRefusal((err as Error).message, err instanceof NeedsOperatorError ? ENGINE_EXIT.NEEDS_OPERATOR : ENGINE_EXIT.FAILURE, { cause: err });
      this.#doneResolve(refusal.exitCode);
      throw refusal;
    }
    log(`daemon: Host serving ${this.#serving().length} Cell(s) on ${this.socket}`);
  }

  /** Go shutdownCells: every live Cell's shutdown in parallel, each bounded. */
  async #shutdownHubs(cause: string): Promise<void> {
    await Promise.all(this.#serving().map(async (c) => {
      await this.#stopHub(c, cause);
    }));
  }

  shutdown(cause: string): Promise<void> {
    this.#shutdown ??= this.#runShutdown(cause);
    return this.#shutdown;
  }

  async #runShutdown(cause: string): Promise<void> {
    this.#opts.log(`daemon: Host shutdown: cause=${cause}`);
    this.#services.slots.pause();
    await Promise.all([this.#server?.close(), this.#shutdownHubs(cause)]);
    await this.#lock?.release();
    this.#doneResolve(ENGINE_EXIT.OK);
  }
}

/** Go daemon.Main's assembly half, up to NewHost (see createEngine). */
export async function assembleStation(launch: EngineLaunch, opts: EngineOptions, services: StationServices): Promise<EngineHost> {
  const env = opts.env;
  const cfgPath = launch.config !== '' ? resolve(opts.cwd, launch.config) : defaultConfigPath(env, opts.home);
  let set: HostSet;
  try {
    set = HostSet.load(cfgPath);
  } catch (err) {
    throw new EngineRefusal((err as Error).message, ENGINE_EXIT.NEEDS_OPERATOR, { cause: err });
  }
  const host = set.host;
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
  const workflowsDir = resolve(opts.cwd, launch.workflowsDir || 'workflows');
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
  const base: HubBase = {
    displayName,
    socketPath: socket,
    flagPinned: flagPinned(launch.set),
    workflowsDir,
    piBin: launch.piBin,
    operatorAgentDir,
    operatorAgentDirExplicit: operatorAgentDir !== '',
    python: host.daemon.python,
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
  const build = (profile: string, file: FileConfig): Promise<HubConfig> =>
    hubConfig(base, {
      profile,
      file,
      hostRoot: dataDir,
      configPath: profile === DefaultProfile ? set.hostPath : set.hubPath(profile),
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
  await mkdir(dataDir, { recursive: true, mode: 0o755 });
  const st = new Station(opts, set, socket, dataDir, services, build, maxConcurrent);
  await st.assembleHubs();
  return st;
}
