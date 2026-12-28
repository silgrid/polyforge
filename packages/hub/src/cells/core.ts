// One Cell's own state; the functions over it live in the files beside this one. A synchronous read-modify-write needs
// no lock; a reload awaits, so it takes applyLock.

import type { KeyObject } from 'node:crypto';
import type { CallOptions, Forwarded } from '../aihub/index.ts';
import type { RuntimeConfig, Plan } from '@polyforge/settings';
import type { LiveState } from '../config/liveconfig.ts';
import type { api, cli } from '../../../contract/index.ts';
import type { MachineKey } from './files.ts';
import type { MachineFaceState } from './machineface.ts';
import { AsyncLock } from './lock.ts';

export interface HubJob {
  workItem: string;
  project: string;
  /** claiming, running, recovering, sealing, paused, … */
  state: string;
}

/** The key never leaves it. */
export interface HubClient {
  heartbeat(req: api.MachineHeartbeat): Promise<api.MachineHeartbeatResult>;
  /** verifies a candidate AIHub address with this client's key */
  me(): Promise<unknown>;
  forward(method: string, pathQuery: string, body: Uint8Array | null, contentType: string, opts?: CallOptions): Promise<Forwarded>;
  setAPIKey(key: string): void;
  setMachineIdentity(machineID: string, key: KeyObject): void;
}

export interface HubQueue {
  /** a claim under way included */
  lenQueued(): number;
  lenPending(): number;
  /** no queued or in-flight submit */
  idle(): boolean;
  maxConcurrent(): number;
  /** throws its refusal */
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
  /** A one-off client to check a candidate key or address; timeoutMs unset = the client's default. */
  newHub(server: string, apiKey: string, timeoutMs?: number): HubClient;
  live: LiveState;
  jobs(): readonly HubJob[];
  queue: HubQueue;
  runningSlots(): number;
  runningTasks(): number;
  /** admitted one-off tasks */
  tasksHeld(): number;
  heartbeatMode(): string;
  hostSlots: HubHostSlots;
  /** the heavy-run admission */
  setVerifyLimits(maxBars: number): void;
  /** null when the Host is not paused */
  hostPauseRefusal(): Error | null;
  /** the Host file over a named Cell's; throws its refusal */
  loadFile(): RuntimeConfig;
  /** why proposed conflicts with another serving Cell's live mapping ("" = none) */
  crossHubConflict(proposed: Plan): string;
  reconcileMapping(): Promise<void>;
  /**
   * Whether the lane is `exclusive: true` in this host's lane set (false when it does not resolve). A bind writes no
   * pin: the first claim pins the lane on the host that runs it.
   */
  laneExclusive(project: string, lane: string): Promise<boolean>;
  liveJobs(): Promise<api.MachineLiveJob[]>;
  liveSlots(): Promise<api.MachineLiveSlots>;
  /** the capability ids this host's checks found */
  liveCapabilities(): string[];
  /** the machine face became available: the connection starts its inbox loop */
  startQueries(): void;
  /** one line, no newline */
  log(line: string): void;
  /** the profile of another serving Cell on this AIHub address, normalized ("" = none) */
  serverHolder(server: string): string;
  /**
   * Restarts this Cell from its file for an AIHub address change: the hub client, the heartbeat and the git remote
   * captured the server at assembly. Returns at once; the Host runs it after the caller's turn.
   */
  reinstall(cause: string): void;
}

/** digest covers server and key, never the key itself. */
export interface KeyCheckMemo {
  digest: string;
  user: string;
  atMs: number;
}

export interface HeartbeatState {
  /** "ok", "error: …", "" before the first beat */
  last: string;
  /** the user AIHub answered for this Cell's credential */
  operator: string;
  /** "" after the next success */
  degraded: string;
  /** a Hub-user mismatch; sticky */
  identity: string;
  /** the last receipt's telemetry_version (0 = AIHub takes no live summary, or no receipt yet) */
  telemetry: number;
  /** of the live summary the last beat carried; null = none carried yet */
  liveKey: string | null;
}

export interface LiveTiming {
  /** sent this long after a change was seen, and never sooner than this after the previous beat */
  debounceMs: number;
  watchEveryMs: number;
}

export interface HubCoreOptions {
  profile: string;
  configPath: string;
  /** cells/<profile> */
  dataDir: string;
  server: string;
  machineID: string;
  launcher: string;
  /** ≤ 0 = disabled */
  heartbeatEveryMs: number;
  defaultHeartbeatMs?: number;
  /** the built-in lanes ("" = none) */
  workflowsDir: string;
  /** keys an explicit launch flag pins */
  flagPinned?: ReadonlySet<string>;
  /** the file-only baseline the Cell started from */
  startupFile: RuntimeConfig;
  /** the effective credential */
  apiKey: string;
  /** a verified AIHub address change waiting for the Cell to go idle ("" = none) */
  pendingServer?: string;
  /** a file credential that differs from the effective one ("" = none) */
  fileAPIKey: string;
  /** "" = open */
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

  /** null until the Cell's run loaded it (setMachineKey) */
  machineKey: MachineKey | null = null;
  effectiveKey: string;
  /** normalized; taken once the Cell is idle ("" = none) */
  pendingServer: string;
  /** the Host is restarting this Cell on the new address: admissions stay refused until it stops */
  serverSwitching = false;
  connNotice = '';
  keyCheck: KeyCheckMemo | null = null;
  readonly hb: HeartbeatState = { last: '', operator: '', degraded: '', identity: '', telemetry: 0, liveKey: null };
  /** One immediate beat outside the failure backoff; unset while the loop is stopped. */
  rebeat?: () => void;
  liveTiming: LiveTiming = { debounceMs: 5_000, watchEveryMs: 2_000 };
  face: MachineFaceState;
  execDisabled: string;
  /** as last applied */
  hubMaxConcurrentJobs: number;
  maxConfigured: number;
  commandPath: string;
  lastAppliedFile: RuntimeConfig;
  reloadStatus: cli.ReloadStatus;
  /** serializes a reload, adoptFileKey and the connection switch */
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
