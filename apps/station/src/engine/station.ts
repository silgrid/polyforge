import { mkdir, stat, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  configFile, dataDir as defaultDataDir, defaultConfigPath, defaultDaemonSocket, defaultMaxConcurrentJobs, DefaultProfile,
  deployEnvFileName, durationMs, resolveHost,
  type HostConfig, type Plan, type RuntimeConfig,
} from '@polyforge/settings';
import { AcceptedWorkMarker, MigrationDirName, hubDir, checkLayout, initLayout } from '@polyforge/workspace';
import { HUBS_ROUTES, HubRegistry, hubStarted, machineIDConflict, reinstallHub, WorkItemsCreatePath } from '@polyforge/hub/host';
import { errorText, PfError } from '@polyforge/kernel';
import { CreateWorkItemRequest } from '@polyforge/hub';
import { ANALYSIS_ROUTES, registerAnalysis, REVIEW_ROUTES, registerReview, ENVS_ROUTES, deployForStep, recoverDeploys, registerEnvs, type EnvsContext } from '@polyforge/execution';
import { TaskSlots } from '@polyforge/session/service';
import { connect, activity, type Connection } from '@polyforge/execution';
import { executionRoutes } from './routes.ts';
import type { StationServices } from '../services.ts';
import { Router } from '@polyforge/identity';
import { stampSessionWriter } from '@polyforge/execution';
import { httpTransport } from './hub-transport.ts';
import { decode, wistatus, type Hub, type RoutePattern, type RouteRequest } from '@polyforge/contract/host';
import { listenStation, type StationServer } from '../faces/socket.ts';
import { TokenRegistry } from '@polyforge/identity';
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
export const STATION_ROUTES: readonly RoutePattern[] = Object.freeze([...HUBS_ROUTES, ...ANALYSIS_ROUTES, ...REVIEW_ROUTES, ...executionRoutes, ...ENVS_ROUTES, ...ENGINE_ROUTES]);

/** Go cellStartBound: how long the Host waits for one Cell to reach its serving point. */
export const hubStartBoundMs = 60_000;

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
    out.push(`${v.env}=${val} is set but no longer read (decision 2026-10-16 G2); the daemon uses ${v.resolved} — if the harness state lives at ${val}, set [host] ${v.key} = ${JSON.stringify(val)} in config.toml and restart the daemon`);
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
  readonly #path: string;
  readonly #registry: HubRegistry;
  readonly #tokens = new TokenRegistry();
  readonly #services: StationServices;
  readonly #connections = new Map<string, Connection>();
  readonly #taskSlots: TaskSlots;
  readonly #harnesses: HarnessProvider;
  readonly #build: (profile: string, file: RuntimeConfig) => Promise<HubConfig>;
  #server: StationServer | null = null;
  #lock: DataDirLock | null = null;
  #shutdown: Promise<void> | null = null;
  #doneResolve!: (code: number) => void;
  #started = false;

  constructor(opts: EngineOptions, path: string, socket: string, dataDir: string, services: StationServices,
    build: (profile: string, file: RuntimeConfig) => Promise<HubConfig>, limits: Required<HostConfig>) {
    this.#opts = opts;
    this.#path = path;
    this.socket = socket;
    this.dataDir = dataDir;
    this.#services = services;
    this.#build = build;
    this.#harnesses = opts.harnesses ?? null;
    this.done = new Promise((res) => (this.#doneResolve = res));
    services.slots.setMax('job', limits.max_jobs);
    services.slots.setMax('heavy', limits.heavy_slots);
    this.#taskSlots = new TaskSlots(services.slots);
    this.#taskSlots.setMax(limits.max_tasks);
    this.#registry = new HubRegistry({
      hostPath: path,
      configDir: dirname(path),
      dataDir,
      coreOf: (hub) => engineOf(hub).core,
      lifecycle: {
        assemble: ({ profile, file }) => this.#assemble(profile, file),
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
      const proxy = row.path === '/aihub/{path...}';
      r.registerRoute(row.method, row.path, row.scope, async req => {
        if (req.method === 'POST' && '/' + req.params.path === WorkItemsCreatePath) await this.#checkCreate(req);
        const res = await serve(req);
        if (proxy) this.#readyWrite(req, res);
        return res;
      });
    }
    registerAnalysis(r, { face: c => this.#connection(c).analysis });
    registerReview(r, { face: c => this.#connection(c).analysis });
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
      if (input?.source === wistatus.SourceButler || input?.status === wistatus.StatusReady) throw new PfError('DAEMON-403', 'A ticket is filed as a draft and gets ready by its review and submit');
      return;
    }
    const { cell, project } = actor.claims;
    if (!project || input?.project !== project || input.source !== wistatus.SourceButler) throw new PfError('DAEMON-403', 'Expected the butler’s own project and source');
    const connection = this.#connection(this.#registry.resolve(cell));
    if (!connection.projects.rows.has(project)) throw new PfError('DAEMON-403', 'Expected a mapped project');
    if (input.status === wistatus.StatusReady) throw new PfError('DAEMON-403', 'A butler files drafts only');
  }

  /** A successful proxied write that made a ticket ready rechecks its project (or all mapped projects without one). */
  #readyWrite(req: RouteRequest, res: { status: number; body?: Uint8Array }): void {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
    if (res.status < 200 || res.status >= 300) return;
    let body: unknown;
    try { body = JSON.parse(Buffer.from(res.body ?? []).toString('utf8')); } catch { return; }
    const answer = body && typeof body === 'object' ? body as { status?: unknown; project?: unknown } : undefined;
    if (answer?.status !== 'ready') return;
    const profile = req.identity.kind === 'user' ? req.identity.profile : req.identity.claims.cell;
    let connection: Connection;
    try { connection = this.#connection(this.#registry.resolve(profile === '' ? DefaultProfile : profile)); }
    catch (error) { this.#opts.log(`daemon: ready check after proxy write: ${(error as Error).message}`); return; }
    const rows = typeof answer.project === 'string' && answer.project !== ''
      ? [connection.projects.rowFor(answer.project)] : [...connection.projects.rows.values()];
    for (const row of rows) {
      if (!row) continue;
      try {
        void Promise.resolve(row.driver.refresh()).catch(error => this.#opts.log(`daemon: ready check after proxy write: ${(error as Error).message}`));
      } catch (error) { this.#opts.log(`daemon: ready check after proxy write: ${(error as Error).message}`); }
    }
  }

  /** What a Cell's environment deploys read (the routes behind `pf ops envs` and a step's env.deploy). */
  #envsContext(c: unknown): EnvsContext {
    const e = engineOf(c);
    return {
      dataDir: this.dataDir,
      configDir: dirname(this.#path),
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
      loadFile: () => configFile(this.#path).runtime(),
      env: this.#opts.env,
      log: (line: string) => this.#opts.log(line),
      now: () => this.#now(),
    };
  }

  async assembleHubs(doc: RuntimeConfig): Promise<void> {
    const file = this.#path;
    for (const profile of new Set([DefaultProfile, ...Object.keys(doc.hub)])) {
      try {
        const hub = await this.#assemble(profile, doc);
        this.#registry.install({ profile, file, hub, invalid: '', removed: false });
      } catch (err) {
        if (profile === DefaultProfile) {
          throw new EngineRefusal(`default Cell (${file}): ${(err as Error).message}`, ENGINE_EXIT.NEEDS_OPERATOR, { cause: err });
        }
        this.#registry.install({ profile, file, hub: null, invalid: `load failure: ${(err as Error).message}`, removed: false });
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

  async #assemble(profile: string, file: RuntimeConfig): Promise<Hub> {
    return HubEngine.assemble(await this.#build(profile, file), this.services());
  }

  #connection(hub: unknown): Connection {
    const engine = engineOf(hub);
    const c = this.#connections.get(engine.profile);
    if (!engine.ready() || !c || this.#shutdown) throw new EngineRefusal('Connection is not ready');
    return c;
  }

  async #stopHub(c: HubEngine, cause: string) {
    const connection = this.#connections.get(c.profile);
    this.#services.unbindExecutionCell(c.profile);
    this.#services.hubs.delete(c.profile);
    this.#connections.delete(c.profile);
    await Promise.all([connection?.stop(), c.shutdown(cause)]);
  }

  /** `align` false leaves reconcile() to start(), which wakes the butlers only once their socket is open. */
  async #startHub(c: HubEngine, align = true): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<'bound'>((r) => (timer = setTimeout(() => r('bound'), hubStartBoundMs)));
    try {
      const running = c.run(async () => {
        const connection = connect(c, this.#services, this.#tokens, this.#taskSlots, this.#opts,
          req => deployForStep(this.#envsContext(c), req));
        this.#services.bindExecutionCell(c.profile, connection);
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
      if (align) await connection.reconcile();
    } catch (error) {
      await this.#stopHub(c, 'connection startup failed');
      throw error;
    } finally { clearTimeout(timer); }
  }

  /** Go Host.Run up to serving: the data-dir guard, the served-layout stamp, the Cells (default first), the socket, the Cells' reconcile(). */
  async start(): Promise<void> {
    if (this.#started) throw new Error('the station was started already');
    this.#started = true;
    const log = this.#opts.log;
    try {
      this.#lock = await acquireDataDirLock(this.dataDir);
    } catch (err) {
      throw new EngineRefusal((err as Error).message, ENGINE_EXIT.FAILURE, { cause: err });
    }
    await recoverDeploys(this.dataDir, this.#now(), log).catch((err: unknown) => log(`station: the interrupted environment deploys were not recovered: ${(err as Error).message}`));
    try {
      await stampServedLayout(this.dataDir, this.#now());
      if (this.#opts.hostPausedOnStart?.()) this.#services.slots.pause();
      const eachHub = async (run: (c: HubEngine) => Promise<void>) => {
        for (const e of this.#registry.sorted()) {
          if (e.hub === null) continue;
          const c = engineOf(e.hub);
          try {
            await run(c);
          } catch (err) {
            if (e.profile === DefaultProfile) throw err;
            await this.#stopHub(c, 'connection startup failed');
            log(`daemon: Cell ${e.profile} isolated: ${(err as Error).message}`);
            this.#registry.install({ ...e, hub: null, invalid: `load failure: ${(err as Error).message}` });
          }
        }
        // a shutdown that arrived meanwhile (a signal during startup) leaves nothing to serve
        if (this.#shutdown !== null) throw new EngineRefusal('the station shut down during its startup', ENGINE_EXIT.OK);
      };
      await eachHub(c => this.#startHub(c, false));
      this.#server = await listenStation({ socket: this.socket, router: this.router, tokens: this.#tokens });
      // Not through #connection(): it refuses during a shutdown, which must still end 0.
      await eachHub(async c => this.#connections.get(c.profile)?.reconcile());
    } catch (err) {
      // a shutdown closes the socket itself, and a second close rejects
      if (this.#shutdown === null) await this.#server?.close();
      await this.#shutdownHubs('default Cell start failure or socket refused');
      this.#lock.release();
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
    this.#lock?.release();
    this.#doneResolve(ENGINE_EXIT.OK);
  }
}

/** The host's data dir: the engine's Cells and the host's custom workflows live under it. */
export function hostDataDir(launch: EngineLaunch, opts: Pick<EngineOptions, 'cwd' | 'env' | 'home'>): string {
  return resolve(opts.cwd, launch.dataDir || defaultDataDir(opts.home, { ...opts.env, HOME: opts.home }));
}

/** Go daemon.Main's assembly half, up to NewHost (see createEngine). */
export async function assembleStation(launch: EngineLaunch, opts: EngineOptions, services: StationServices): Promise<EngineHost> {
  const env = { ...opts.env, HOME: opts.home };
  const cfgPath = launch.config ? resolve(opts.cwd, launch.config) : defaultConfigPath(env);
  const dataDir = hostDataDir(launch, opts);
  let doc: RuntimeConfig;
  let host: Required<HostConfig>;
  try {
    doc = configFile(cfgPath).runtime();
    // Clients discover the socket from their environment, not the daemon's --data-dir.
    const socket = doc.host.socket ?? defaultDaemonSocket(env);
    host = resolveHost({ ...doc.host, socket }, { ...env, POLYFORGE_DATA_DIR: dataDir });
  } catch (err) {
    throw new EngineRefusal((err as Error).message, ENGINE_EXIT.NEEDS_OPERATOR, { cause: err });
  }
  const socket = resolve(opts.cwd, launch.socket || opts.env.PF_DAEMON_SOCKET || host.socket);
  try {
    const { fresh } = checkLayout(dataDir);
    if (fresh) initLayout(dataDir);
  } catch (err) {
    throw new EngineRefusal((err as Error).message, ENGINE_EXIT.NEEDS_OPERATOR, { cause: err });
  }
  const displayName = launch.displayName !== '' ? launch.displayName : hostname();
  const workflowsDir = resolve(opts.cwd, launch.workflowsDir || 'workflows');
  const flags = launch.set;
  const stepTimeoutMs = flags.has('step-timeout') ? launch.stepTimeoutMs : durationMs(host.step_timeout);
  const stallWindowMs = flags.has('stall-window') ? launch.stallWindowMs : durationMs(host.stall_window);
  const harnessRoot = flags.has('harness-root') ? launch.harnessRoot : host.harness_root;
  const operatorAgentDir = flags.has('operator-agent-dir') ? launch.operatorAgentDir : host.operator_agent_dir;
  if (flags.has('max-concurrent-jobs')) {
    host.max_jobs = launch.maxConcurrentJobs > 0 ? launch.maxConcurrentJobs : defaultMaxConcurrentJobs();
  }
  const envWarnings = retiredEnvWarnings(env, harnessRoot, dataDir, operatorAgentDir, opts.home);
  for (const w of envWarnings) opts.log(`pf daemon: WARNING: ${w}`);
  const base: HubBase = {
    displayName,
    socketPath: socket,
    flagPinned: flagPinned(launch.set),
    workflowsDir,
    piBin: launch.piBin,
    operatorAgentDir,
    operatorAgentDirExplicit: flags.has('operator-agent-dir') ? !!launch.operatorAgentDir : !!doc.host.operator_agent_dir,
    python: '',
    containerEngine: host.container_engine,
    maxConcurrent: host.max_jobs,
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
  const build = (profile: string, file: RuntimeConfig): Promise<HubConfig> =>
    hubConfig(base, {
      profile,
      file,
      hostRoot: dataDir,
      configPath: cfgPath,
      harnessRoot,
      gitRemoteBase: launch.gitRemoteBase,
      flagServer: launch.server,
      flagAPIKey: launch.apiKey,
      flagMachineID: launch.machineId,
      flagClaudeBin: launch.claudeBin,
      flagStepTimeout: flags.has('step-timeout'),
      flagStallWindow: flags.has('stall-window'),
      flagHeartbeat: flags.has('heartbeat-every'),
    });
  await mkdir(dataDir, { recursive: true, mode: 0o755 });
  const st = new Station(opts, cfgPath, socket, dataDir, services, build, host);
  await st.assembleHubs(doc);
  return st;
}
