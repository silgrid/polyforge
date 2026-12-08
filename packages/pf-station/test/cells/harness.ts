// harness.ts — the Cell face tests' fixtures (polyforge#286 dev.29 E5): temp dirs, a CellCore over fake runtime
// ports, a Cell registry with a scripted lifecycle, and a key-to-user AIHub on 127.0.0.1 (the suites run in a network
// namespace: tools/netns-run.sh). Go: daemon/helpers_test.go newTestDaemon, drain_test.go keyUserHub.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { AihubClient } from '@polyforge/pf-core/aihub';
import { LiveState, Plan, parseConfigText, type CellConfig, type Config } from '@polyforge/pf-core/config';
import type { api } from '@polyforge/pf-core/contract';
import { ContractVersion, load as loadLane } from '@polyforge/pf-core/workflow';
import type { Cell } from '../../src/routes/index.ts';
import {
  CellCore,
  CellRegistry,
  initialFace,
  type CellHub,
  type CellJob,
  type CellLifecycle,
  type CellPorts,
} from '../../src/cells/index.ts';

/** A temp dir removed when t ends. */
export function tempDir(t: TestContext, prefix = 'e5-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A Config parsed from TOML text (pf-core's loader, as the reload reads a file). */
export function configOf(text: string, path = '/tmp/cli.toml'): Config {
  return parseConfigText(path, text);
}

/** A scripted CellHub: heartbeat answers (or throws) per the script; forward records and answers. */
export class FakeHub implements CellHub {
  key: string;
  identity: { machineID: string } | null = null;
  beats: api.MachineHeartbeat[] = [];
  forwards: { method: string; pathQuery: string; body: string; contentType: string }[] = [];
  heartbeatAnswer: (req: api.MachineHeartbeat, key: string) => Promise<api.MachineHeartbeatResult> = async () => ({
    registered: false,
    machine_id: 'm-test',
    operator_id: 'usr_1',
  });
  /** GET /api/v1/me with this client's key (ROTDRAIN's probe): resolves (the key works) or rejects as the AIHub refused */
  meAnswer: (key: string) => Promise<unknown> = async () => ({});
  forwardAnswer: (method: string, pathQuery: string, body: Uint8Array | null) => Promise<{ status: number; contentType: string; body: Buffer }> = async () => ({
    status: 200,
    contentType: 'application/json',
    body: Buffer.from('{}'),
  });
  constructor(key = '') {
    this.key = key;
  }
  async heartbeat(req: api.MachineHeartbeat): Promise<api.MachineHeartbeatResult> {
    this.beats.push(req);
    return this.heartbeatAnswer(req, this.key);
  }
  async me(): Promise<unknown> {
    return this.meAnswer(this.key);
  }
  async forward(method: string, pathQuery: string, body: Uint8Array | null, contentType: string) {
    this.forwards.push({ method, pathQuery, body: Buffer.from(body ?? []).toString('utf8'), contentType });
    return this.forwardAnswer(method, pathQuery, body);
  }
  setAPIKey(key: string): void {
    this.key = key;
  }
  setMachineIdentity(machineID: string): void {
    this.identity = { machineID };
  }
}

/** The mutable runtime state behind fake ports. */
export interface FakeRuntime {
  jobs: CellJob[];
  queued: number;
  pending: number;
  idle: boolean;
  maxConcurrent: number;
  running: number;
  runningTasks: number;
  tasksHeld: number;
  hostMax: number;
  hostTaskMax: number;
  verifyLimits: [number, number] | null;
  upgradeRefusal: Error | null;
  file: () => Config;
  conflict: (p: Plan) => string;
  logs: string[];
  queriesStarted: number;
  userLanesReported: number;
  /** the pins laneBinding answers, keyed `<project> <lane>` (absent: none resolves) */
  pins?: Map<string, api.LanePin>;
  /** the `<project> <lane>` keys laneBinding answers exclusive for */
  exclusive?: Set<string>;
  /** the live summary's jobs and slots the ports answer (FLEET); liveFail makes liveJobs reject */
  liveJobs: api.MachineLiveJob[];
  liveSlots: api.MachineLiveSlots;
  liveFail: Error | null;
  liveReads: number;
  /** the runtime's post-rotation checks (reverifyHeld): how many ran, what they answer, or the error they reject with */
  reverifies: number;
  reverifyReleased: number;
  reverifyFail: Error | null;
  /** the other Cells' addresses serverHolder answers (normalized address → profile; absent: none) */
  serverHolders?: Map<string, string>;
  /** the causes the Cell asked the Host to restart it for */
  reinstalls?: string[];
}

/** CellPorts over a FakeRuntime and a FakeHub; newHub answers hubs[key] ?? a FakeHub on that key. */
export function fakePorts(hub: CellHub, live: LiveState, rt: FakeRuntime, newHub?: (server: string, key: string, timeoutMs?: number) => CellHub): CellPorts {
  return {
    hub,
    newHub: newHub ?? ((_s, k) => new FakeHub(k)),
    live,
    jobs: () => rt.jobs,
    queue: {
      lenQueued: () => rt.queued,
      lenPending: () => rt.pending,
      idle: () => rt.idle,
      maxConcurrent: () => rt.maxConcurrent,
      setMaxConcurrent: (n) => {
        if (n < 1) throw new Error('max must be >= 1');
        rt.maxConcurrent = n;
      },
    },
    runningSlots: () => rt.running,
    runningTasks: () => rt.runningTasks,
    tasksHeld: () => rt.tasksHeld,
    heartbeatMode: () => 'interactive',
    hostSlots: {
      max: () => rt.hostMax,
      setMax: (n) => {
        rt.hostMax = n;
      },
      setTaskMax: (n) => {
        rt.hostTaskMax = n;
      },
    },
    setVerifyLimits: (a, b) => {
      rt.verifyLimits = [a, b];
    },
    upgradeDrainRefusal: () => rt.upgradeRefusal,
    loadFile: () => rt.file(),
    crossCellConflict: (p) => rt.conflict(p),
    reportUserLanes: () => {
      rt.userLanesReported++;
    },
    laneBinding: async (project, lane) => ({ pin: rt.pins?.get(project + ' ' + lane) ?? null, exclusive: rt.exclusive?.has(project + ' ' + lane) ?? false }),
    startQueries: () => {
      rt.queriesStarted++;
    },
    log: (line) => {
      rt.logs.push(line);
    },
    liveJobs: async () => {
      rt.liveReads++;
      if (rt.liveFail !== null) throw rt.liveFail;
      return rt.liveJobs.map((j) => ({ ...j }));
    },
    liveSlots: async () => ({ ...rt.liveSlots }),
    liveCapabilities: () => [],
    reverifyHeld: async () => {
      rt.reverifies++;
      if (rt.reverifyFail !== null) throw rt.reverifyFail;
      return rt.reverifyReleased;
    },
    serverHolder: (server) => rt.serverHolders?.get(server) ?? '',
    reinstall: (cause) => {
      (rt.reinstalls ??= []).push(cause);
    },
  };
}

/** One test Cell: its core, its fake runtime and hub. */
export interface TestCell {
  core: CellCore;
  rt: FakeRuntime;
  hub: FakeHub;
  /** the Cell object the registry holds */
  cell: Cell;
}

export interface TestCellOptions {
  profile?: string;
  dataDir: string;
  configPath?: string;
  server?: string;
  apiKey?: string;
  pendingAPIKey?: string;
  fileAPIKey?: string;
  machineID?: string;
  launcher?: string;
  /** the startup file (default: server + api_key + one workspace) */
  file?: Config;
  workflowsDir?: string;
  flagPinned?: string[];
  execDisabled?: string;
  chosenRole?: string;
  hub?: FakeHub;
  newHub?: (server: string, key: string, timeoutMs?: number) => CellHub;
}

/** The registry's Cell → CellCore map (E6 keeps its own). */
export const cores = new WeakMap<Cell, CellCore>();
export const coreOf = (c: Cell): CellCore => {
  const core = cores.get(c);
  if (core === undefined) throw new Error(`no CellCore for Cell ${c.profile}`);
  return core;
};

/** A CellCore over fake ports (Go newTestDaemon's role for the Cell face). */
export function testCell(o: TestCellOptions): TestCell {
  const profile = o.profile ?? 'default';
  const server = o.server ?? 'http://hub.test:8420';
  const apiKey = o.apiKey ?? 'k-old';
  const file = o.file ?? configOf(`server = "${server}"\napi_key = "${apiKey}"\n`, o.configPath ?? join(o.dataDir, 'cli.toml'));
  const hub = o.hub ?? new FakeHub(apiKey);
  const live = new LiveState(file.mapping, file.claudeBin, file.daemon.stepTimeout, file.daemon.stallWindow);
  const rt: FakeRuntime = {
    jobs: [],
    queued: 0,
    pending: 0,
    idle: true,
    maxConcurrent: 4,
    running: 0,
    runningTasks: 0,
    tasksHeld: 0,
    hostMax: 4,
    hostTaskMax: 0,
    verifyLimits: null,
    upgradeRefusal: null,
    file: () => file,
    conflict: () => '',
    logs: [],
    queriesStarted: 0,
    userLanesReported: 0,
    liveJobs: [],
    liveSlots: { max: 4, busy: 0, pending: 0, tasks_max: 2, tasks_busy: 0 },
    liveFail: null,
    liveReads: 0,
    reverifies: 0,
    reverifyReleased: 0,
    reverifyFail: null,
  };
  const core = new CellCore({
    profile,
    configPath: o.configPath ?? join(o.dataDir, 'cli.toml'),
    dataDir: o.dataDir,
    server,
    machineID: o.machineID ?? `m-${profile}`,
    launcher: o.launcher ?? '',
    heartbeatEveryMs: 0,
    workflowsDir: o.workflowsDir ?? '',
    flagPinned: new Set(o.flagPinned ?? []),
    startupFile: file,
    apiKey,
    pendingAPIKey: o.pendingAPIKey ?? '',
    fileAPIKey: o.fileAPIKey ?? '',
    execDisabled: o.execDisabled ?? '',
    cellMaxConcurrentJobs: file.daemon.cellMaxConcurrentJobs,
    maxConfigured: 4,
    commandPath: file.daemon.commandPath,
    face: initialFace(o.chosenRole ?? '', o.launcher ?? ''),
    ports: fakePorts(hub, live, rt, o.newHub),
  });
  const cell: Cell = { profile };
  cores.set(cell, core);
  return { core, rt, hub, cell };
}

/** A scripted lifecycle: assemble builds a testCell from the Cell file; start/stop record. */
export class ScriptedLifecycle implements CellLifecycle {
  started: string[] = [];
  stopped: string[] = [];
  built = new Map<string, TestCell>();
  failStart: Map<string, string> = new Map();
  readonly hostData: string;
  constructor(hostData: string) {
    this.hostData = hostData;
  }
  async assemble(c: CellConfig): Promise<Cell> {
    const cfg = c.cfg!;
    const dataDir = join(this.hostData, 'cells', c.profile);
    mkdirSync(dataDir, { recursive: true });
    const tc = testCell({
      profile: c.profile,
      dataDir,
      configPath: c.path,
      server: cfg.server,
      apiKey: cfg.apiKey,
      file: cfg,
      machineID: cfg.daemon.machineID !== '' ? cfg.daemon.machineID : `m-${c.profile}`,
    });
    this.built.set(c.profile, tc);
    return tc.cell;
  }
  async start(cell: Cell): Promise<void> {
    const why = this.failStart.get(cell.profile);
    if (why !== undefined) throw new Error(why);
    this.started.push(cell.profile);
  }
  async stop(cell: Cell, cause: string): Promise<void> {
    this.stopped.push(`${cell.profile}: ${cause}`);
  }
}

/** A Host on disk: <dir>/conf/cli.toml (+ named Cell files) and <dir>/data; the default Cell installed. */
export function testHost(t: TestContext, hostToml = 'server = "http://hub.test:8420"\napi_key = "k-old"\n') {
  const dir = tempDir(t);
  const conf = join(dir, 'conf');
  const data = join(dir, 'data');
  mkdirSync(conf, { recursive: true });
  mkdirSync(join(data, 'cells', 'default'), { recursive: true });
  const hostPath = join(conf, 'cli.toml');
  writeFileSync(hostPath, hostToml);
  const lifecycle = new ScriptedLifecycle(data);
  const reg = new CellRegistry({ hostPath, configDir: conf, dataDir: data, coreOf, lifecycle });
  const def = testCell({ profile: 'default', dataDir: join(data, 'cells', 'default'), configPath: hostPath, file: configOf(hostToml, hostPath) });
  reg.install({ profile: 'default', file: hostPath, cell: def.cell, invalid: '', removed: false });
  const writeCell = (profile: string, toml: string) => writeFileSync(join(conf, `cli-${profile}.toml`), toml);
  return { dir, conf, data, hostPath, reg, lifecycle, def, writeCell };
}

/** Go keyUserHub: answers the machine heartbeat with the Hub user each key belongs to; an unknown key is refused 401. */
export async function keyUserHub(t: TestContext, users: Record<string, string>, onBeat?: (key: string) => void): Promise<string> {
  const srv: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on('end', () => {
      const key = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      onBeat?.(key);
      const user = users[key];
      if (user === undefined || req.url !== '/api/v1/machines/heartbeat') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"code":"AUTH-401","detail":"invalid api key"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ registered: false, machine_id: 'm-test', operator_id: user }) + '\n');
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const addr = srv.address();
  if (addr === null || typeof addr === 'string') throw new Error('no address');
  return `http://127.0.0.1:${addr.port}`;
}

/** newHub over the real pf-core client (Go aihubclient.New): the verify-key texts are the client's own. */
export const realHub = (server: string, key: string): CellHub => new AihubClient(server, key, { timeoutMs: 5_000 });

export { Plan };

/** Go workflowtest.WriteLane: lane name under root (front = the yaml after the header), a definition per step. */
export function writeLane(root: string, name: string, front: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, 'steps'), { recursive: true });
  writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n` + front);
  for (const s of loadLane(dir).lane?.steps ?? []) {
    writeFileSync(join(dir, 'steps', s.id + '.md'), `---\nname: ${s.id}\ndescription: test definition ${s.id}\n---\n\nRun ${s.id}.\n`);
  }
  const { errors } = loadLane(dir);
  if (errors.length > 0) throw new Error(`lane fixture ${name}: ${JSON.stringify(errors)}`);
  return dir;
}
