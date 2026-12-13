// harness.ts — the Cell face tests' fixtures (polyforge#286 dev.29 E5): temp dirs, a CellCore over fake runtime
// ports, a Cell registry with a scripted lifecycle, and a key-to-user AIHub on 127.0.0.1 (the suites run in a network
// namespace: tools/netns-run.sh). Go: daemon/helpers_test.go newTestDaemon, drain_test.go keyUserHub.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { laneReader, recordingHub } from '../../../../test/ts/hub.mts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { httpHub } from '../../../../test/ts/http-hub.mts';
import { LiveState } from '../../src/config/liveconfig.ts';
import { configFile, Plan, workspacePlan, type RuntimeConfig } from '@polyforge/settings';
import type { api } from '../../../contract/index.ts';
import type { Hub } from '@polyforge/contract/host';
import {
  HubCore,
  HubRegistry,
  initialFace,
  type HubClient,
  type HubJob,
  type HubLifecycle,
  type HubPorts,
} from '../../src/cells/index.ts';

/** A temp dir removed when t ends. */
export function tempDir(t: TestContext, prefix = 'e5-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

export function configOf(text: string, path: string): RuntimeConfig {
  writeFileSync(path, text, { mode: 0o600 });
  return configFile(path).runtime();
}

/** A scripted CellHub: heartbeat answers (or throws) per the script; forward records and answers. */
export class FakeHub implements HubClient {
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
  jobs: HubJob[];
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
  hostPauseRefusal: Error | null;
  file: () => RuntimeConfig;
  conflict: (p: Plan) => string;
  logs: string[];
  queriesStarted: number;
  mappingReconciliations: number;
  /** the `<project> <lane>` keys laneExclusive answers true for */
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
export function fakePorts(hub: HubClient, live: LiveState, rt: FakeRuntime, newHub?: (server: string, key: string, timeoutMs?: number) => HubClient): HubPorts {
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
    hostPauseRefusal: () => rt.hostPauseRefusal,
    loadFile: () => rt.file(),
    crossHubConflict: (p) => rt.conflict(p),
    reconcileMapping: async () => {
      rt.mappingReconciliations++;
    },
    laneExclusive: async (project, lane) => rt.exclusive?.has(project + ' ' + lane) ?? false,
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
export interface TestHubContext {
  core: HubCore;
  rt: FakeRuntime;
  hub: FakeHub;
  /** the Cell object the registry holds */
  hubRef: Hub;
}

export interface TestHubOptions {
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
  file?: RuntimeConfig;
  workflowsDir?: string;
  flagPinned?: string[];
  execDisabled?: string;
  chosenRole?: string;
  hub?: FakeHub;
  newHub?: (server: string, key: string, timeoutMs?: number) => HubClient;
}

/** The registry's Cell → CellCore map (E6 keeps its own). */
export const cores = new WeakMap<Hub, HubCore>();
export const coreOf = (c: Hub): HubCore => {
  const core = cores.get(c);
  if (core === undefined) throw new Error(`no CellCore for Cell ${c.profile}`);
  return core;
};

/** A CellCore over fake ports (Go newTestDaemon's role for the Cell face). */
export function testHubContext(o: TestHubOptions): TestHubContext {
  const profile = o.profile ?? 'default';
  const server = o.server ?? 'http://hub.test:8420';
  const apiKey = o.apiKey ?? 'k-old';
  const file = o.file ?? { host: {}, hub: { [profile]: { server, api_key: apiKey } }, workspace: {} };
  const hub = o.hub ?? new FakeHub(apiKey);
  const live = new LiveState(workspacePlan(file, profile), file.host.claude_bin ?? '', 0n, 0n);
  live.setProjects(profile, file.workspace);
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
    hostPauseRefusal: null,
    file: () => file,
    conflict: () => '',
    logs: [],
    queriesStarted: 0,
    mappingReconciliations: 0,
    liveJobs: [],
    liveSlots: { max: 4, busy: 0, pending: 0, tasks_max: 2, tasks_busy: 0 },
    liveFail: null,
    liveReads: 0,
    reverifies: 0,
    reverifyReleased: 0,
    reverifyFail: null,
  };
  const core = new HubCore({
    profile,
    configPath: o.configPath ?? join(o.dataDir, 'config.toml'),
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
    hubMaxConcurrentJobs: file.hub[profile]?.max_jobs ?? 0,
    maxConfigured: 4,
    commandPath: file.host.command_path?.join(':') ?? '',
    face: initialFace(o.chosenRole ?? '', o.launcher ?? ''),
    ports: fakePorts(hub, live, rt, o.newHub),
  });
  if (o.workflowsDir) core.ports.laneExclusive = laneReader(o.workflowsDir, project => {
    try { return live.getMapping().workspaceFor(project) || o.dataDir; }
    catch { return o.dataDir; }
  });
  const hubRef: Hub = { profile };
  cores.set(hubRef, core);
  return { core, rt, hub, hubRef };
}

/** A scripted lifecycle: assemble builds a testCell from the Cell file; start/stop record. */
export class ScriptedLifecycle implements HubLifecycle {
  started: string[] = [];
  stopped: string[] = [];
  built = new Map<string, TestHubContext>();
  failStart: Map<string, string> = new Map();
  readonly hostData: string;
  constructor(hostData: string) {
    this.hostData = hostData;
  }
  async assemble(c: { profile: string; file: RuntimeConfig }): Promise<Hub> {
    const cfg = c.file.hub[c.profile]!;
    const dataDir = join(this.hostData, 'cells', c.profile);
    mkdirSync(dataDir, { recursive: true });
    const tc = testHubContext({
      profile: c.profile,
      dataDir,
      configPath: join(this.hostData, '..', 'conf', 'config.toml'),
      server: cfg.server,
      apiKey: cfg.api_key,
      file: c.file,
      machineID: cfg.machine_id || `m-${c.profile}`,
    });
    this.built.set(c.profile, tc);
    return tc.hubRef;
  }
  async start(hubRef: Hub): Promise<void> {
    const why = this.failStart.get(hubRef.profile);
    if (why !== undefined) throw new Error(why);
    this.started.push(hubRef.profile);
  }
  async stop(hubRef: Hub, cause: string): Promise<void> {
    this.stopped.push(`${hubRef.profile}: ${cause}`);
  }
}

export function testHost(t: TestContext, hostToml = '[hub.default]\nserver = "http://hub.test:8420"\napi_key = "k-old"\n') {
  const dir = tempDir(t);
  const conf = join(dir, 'conf');
  const data = join(dir, 'data');
  mkdirSync(conf, { recursive: true });
  mkdirSync(join(data, 'cells', 'default'), { recursive: true });
  const hostPath = join(conf, 'config.toml');
  const lifecycle = new ScriptedLifecycle(data);
  const reg = new HubRegistry({ hostPath, configDir: conf, dataDir: data, coreOf, lifecycle });
  const def = testHubContext({ profile: 'default', dataDir: join(data, 'cells', 'default'), configPath: hostPath, file: configOf(hostToml, hostPath) });
  reg.install({ profile: 'default', file: hostPath, hub: def.hubRef, invalid: '', removed: false });
  const named = new Map<string, string>();
  const writeHub = (profile: string, toml: string) => {
    named.set(profile, `[hub.${profile}]\n${toml}`);
    return configOf([hostToml, ...named.values()].join('\n'), hostPath);
  };
  return { dir, conf, data, hostPath, reg, lifecycle, def, writeHub };
}

/** Go keyUserHub: answers the machine heartbeat with the Hub user each key belongs to; an unknown key is refused 401. */
export async function keyUserHub(t: TestContext, users: Record<string, string>, onBeat?: (key: string) => void): Promise<string> {
  const { url } = await recordingHub(t, req => {
    const key = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    onBeat?.(key);
    const user = users[key];
    const headers = { 'content-type': 'application/json' };
    return user === undefined || req.uri !== '/api/v1/machines/heartbeat'
      ? { status: 401, headers, body: '{"code":"AUTH-401","detail":"invalid api key"}' }
      : { status: 200, headers, body: JSON.stringify({ registered: false, machine_id: 'm-test', operator_id: user }) + '\n' };
  });
  return url;
}

/** newHub over the AIHub client (Go aihubclient.New): the verify-key texts are the client's own. */
export const realHub = (server: string, key: string): HubClient => httpHub(server, key, { timeoutMs: 5_000 });

export { Plan };

export function writeLane(root: string, name: string, exclusive: boolean) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'LANE.md'), `---\nformat: 1\nlane: ${name}\nsummary: test\nexclusive: ${exclusive}\nsteps:\n  - { id: check, run: tool:sync }\n---\n`);
}
