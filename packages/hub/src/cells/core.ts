import type { KeyObject } from 'node:crypto';
import type { CallOptions, Forwarded } from '../aihub/index.ts';
import type { RuntimeConfig, Plan } from '@polyforge/settings';
import type { LiveState } from '../config/liveconfig.ts';
import type { api, cli } from '@polyforge/contract/host';
import type { MachineKey } from './files.ts';
import type { MachineFaceState } from './machineface.ts';
import { AsyncLock } from './lock.ts';

export interface HubJob {
  workItem: string;
  slug?: string;
  project: string;
  state: string;
}

export interface HubClient {
  heartbeat(req: api.MachineHeartbeat): Promise<api.MachineHeartbeatResult>;
  me(): Promise<unknown>;
  forward(method: string, pathQuery: string, body: Uint8Array | null, contentType: string, opts?: CallOptions): Promise<Forwarded>;
  setAPIKey(key: string): void;
  setMachineIdentity(machineID: string, key: KeyObject): void;
}

export interface HubQueue {
  lenQueued(): number;
  lenPending(): number;
  idle(): boolean;
  maxConcurrent(): number;
  setMaxConcurrent(n: number): void;
}

export interface HubHostSlots {
  max(): number;
  setMax(n: number): void;
  setTaskMax(n: number): void;
}

export interface HubPorts {
  publish?(topic: string, kind: 'hub.heartbeat', data: { last: string; operator: string }): void;
  hub: HubClient;
  newHub(server: string, apiKey: string, timeoutMs?: number): HubClient;
  live: LiveState;
  jobs(): readonly HubJob[];
  queue: HubQueue;
  runningSlots(): number;
  runningTasks(): number;
  tasksHeld(): number;
  heartbeatMode(): string;
  hostSlots: HubHostSlots;
  setVerifyLimits(maxBars: number): void;
  hostPauseRefusal(): Error | null;
  loadFile(): RuntimeConfig;
  crossHubConflict(proposed: Plan): string;
  reconcileMapping(): Promise<void>;
  laneExclusive(project: string, lane: string): Promise<boolean>;
  liveJobs(): Promise<api.MachineLiveJob[]>;
  liveSlots(): Promise<api.MachineLiveSlots>;
  liveCapabilities(): string[];
  /** null until this AIHub's tickets are read: AIHub takes [] for every question answered. */
  questions(): api.MachineQuestion[] | null;
  agents(): api.AgentState[];
  letters(): api.LetterProgress[];
  startQueries(): void;
  log(line: string): void;
  serverHolder(server: string): string;
  reinstall(cause: string): void;
}

export interface KeyCheckMemo {
  digest: string;
  user: string;
  atMs: number;
}

export interface HeartbeatState {
  last: string;
  operator: string;
  degraded: string;
  identity: string;
  liveKey: string | null;
}

export interface LiveTiming {
  debounceMs: number;
  watchEveryMs: number;
}

export interface HubCoreOptions {
  profile: string;
  configPath: string;
  dataDir: string;
  server: string;
  machineID: string;
  launcher: string;
  heartbeatEveryMs: number;
  defaultHeartbeatMs?: number;
  workflowsDir: string;
  flagPinned?: ReadonlySet<string>;
  startupFile: RuntimeConfig;
  apiKey: string;
  pendingServer?: string;
  fileAPIKey: string;
  execDisabled: string;
  hubMaxConcurrentJobs: number;
  maxConfigured: number;
  commandPath: string;
  face: MachineFaceState;
  ports: HubPorts;
}

export class HubCore {
  readonly profile: string;
  readonly configPath: string;
  readonly dataDir: string;
  readonly server: string;
  readonly machineID: string;
  readonly launcher: string;
  heartbeatEveryMs: number;
  readonly defaultHeartbeatMs: number;
  readonly workflowsDir: string;
  readonly flagPinned: ReadonlySet<string>;
  readonly startupFile: RuntimeConfig;
  readonly fileAPIKey: string;
  readonly ports: HubPorts;

  machineKey: MachineKey | null = null;
  effectiveKey: string;
  pendingServer: string;
  serverSwitching = false;
  connNotice = '';
  keyCheck: KeyCheckMemo | null = null;
  readonly hb: HeartbeatState = { last: '', operator: '', degraded: '', identity: '', liveKey: null };
  rebeat?: () => void;
  liveTiming: LiveTiming = { debounceMs: 5_000, watchEveryMs: 2_000 };
  face: MachineFaceState;
  execDisabled: string;
  hubMaxConcurrentJobs: number;
  maxConfigured: number;
  commandPath: string;
  lastAppliedFile: RuntimeConfig;
  reloadStatus: cli.ReloadStatus;
  readonly applyLock = new AsyncLock();

  constructor(opts: HubCoreOptions) {
    this.profile = opts.profile;
    this.configPath = opts.configPath;
    this.dataDir = opts.dataDir;
    this.server = opts.server;
    this.machineID = opts.machineID;
    this.launcher = opts.launcher;
    this.heartbeatEveryMs = opts.heartbeatEveryMs;
    this.defaultHeartbeatMs = opts.defaultHeartbeatMs ?? opts.heartbeatEveryMs;
    this.workflowsDir = opts.workflowsDir;
    this.flagPinned = opts.flagPinned ?? new Set();
    this.startupFile = opts.startupFile;
    this.fileAPIKey = opts.fileAPIKey;
    this.ports = opts.ports;
    this.effectiveKey = opts.apiKey;
    this.pendingServer = opts.pendingServer ?? '';
    this.face = opts.face;
    this.execDisabled = opts.execDisabled;
    this.hubMaxConcurrentJobs = opts.hubMaxConcurrentJobs;
    this.maxConfigured = opts.maxConfigured;
    this.commandPath = opts.commandPath;
    this.lastAppliedFile = opts.startupFile;
    this.reloadStatus = {};
  }
}

export function setMachineKey(core: HubCore, mk: MachineKey): void {
  core.machineKey = mk;
  core.ports.hub.setMachineIdentity(core.machineID, mk.key);
}
