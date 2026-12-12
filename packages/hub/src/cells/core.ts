// core.ts — one Cell's own state as the Cell face keeps it (polyforge#286 dev.29 E5). Go: the *Daemon fields the
// Cell-face files read and write — drain.go (effectiveKey, pendingKey, connNotice, keyCheck, admitting), heartbeat.go
// (hb), machineface.go (face), reload.go (lastAppliedFile, reloadStatus, execDisabled, maxConfigured,
// CellMaxConcurrentJobs, commandPath) — and the runtime pieces they reach (d.rt, d.q, d.tasks, d.live, d.hub, …),
// which the engine assembly (E6) owns and hands in as CellPorts.
//
// TS shape (F1 coding rules): the state is a plain class; Go's methods are functions over it in the file named after
// the Go file (drain.ts, heartbeat.ts, machineface.ts, reload.ts, identity.ts, profiles.ts). Go's reloadMu/hb.mu/
// mfaceMu/drainGate guard memory a goroutine shares; on one event loop a synchronous read-modify-write needs none.
// reloadApplyMu (it is held across the reload's awaits) is the one lock kept: CellCore.applyLock.

import type { KeyObject } from 'node:crypto';
import type { CallOptions, Forwarded } from '../aihub/index.ts';
import type { Config, Plan } from '../../../settings/src/index.ts';
import type { LiveState } from '../config/liveconfig.ts';
import type { api, cli } from '../../../contract/index.ts';
import type * as workflow from '@polyforge/pf-core/workflow';
import type { MachineKey } from './files.ts';
import type { MachineFaceState } from './machineface.ts';
import { AsyncLock } from './lock.ts';

/** Go runtime.JobInfo's fields the Cell face reads (d.rt.List()). */
export interface HubJob {
  workItem: string;
  project: string;
  /** Go runtime.State: claiming, running, recovering, sealing, paused, … */
  state: string;
}

/** The Cell's AIHub client as the Cell face uses it (AihubClient satisfies it). The key never leaves it. */
export interface HubClient {
  heartbeat(req: api.MachineHeartbeat): Promise<api.MachineHeartbeatResult>;
  /** GET /api/v1/me with this client's key (dev.31 ROTDRAIN's probe: does the AIHub take the key?) */
  me(): Promise<unknown>;
  forward(method: string, pathQuery: string, body: Uint8Array | null, contentType: string, opts?: CallOptions): Promise<Forwarded>;
  setAPIKey(key: string): void;
  setMachineIdentity(machineID: string, key: KeyObject): void;
}

/** The Cell's submit queue facts (Go d.q). */
export interface HubQueue {
  /** Go LenQueued: queued submits, a claim under way included */
  lenQueued(): number;
  /** Go LenPending */
  lenPending(): number;
  /** Go Idle: no queued or in-flight submit (one snapshot) */
  idle(): boolean;
  /** Go MaxConcurrent */
  maxConcurrent(): number;
  /** Go SetMaxConcurrent (throws its refusal) */
  setMaxConcurrent(n: number): void;
}

/** The Host's shared bounds a Cell's reload moves (Go cfg.HostSlots, cfg.HostSlots.tasks). */
export interface HubHostSlots {
  max(): number;
  setMax(n: number): void;
  setTaskMax(n: number): void;
}

/** What the engine assembly (E6) hands one Cell's face: the runtime pieces Go's *Daemon held. */
export interface HubPorts {
  publish?(topic: string, kind: 'hub.heartbeat', data: { last: string; operator: string }): void;
  /** Go d.hub: the Cell's own client (its effective key, its machine identity) */
  hub: HubClient;
  /**
   * Go aihubclient.New(server, key): a one-off client for a candidate key's heartbeat (verifyKeyUser) or a key's
   * probe (ROTDRAIN; timeoutMs bounds it, else the client's default)
   */
  newHub(server: string, apiKey: string, timeoutMs?: number): HubClient;
  /** Go d.live */
  live: LiveState;
  /** Go d.rt.List() */
  jobs(): readonly HubJob[];
  /** Go d.q */
  queue: HubQueue;
  /** Go len(d.occupiedSlots()) */
  runningSlots(): number;
  /** Go d.tasks.Summarize().Running */
  runningTasks(): number;
  /** Go d.tasksHeld.Load(): admitted one-off tasks */
  tasksHeld(): number;
  /** Go d.modes.HeartbeatMode() */
  heartbeatMode(): string;
  /** Go cfg.HostSlots (the TS station always hosts its Cells) */
  hostSlots: HubHostSlots;
  /** Go d.verifyQ.SetLimits (the heavy-run admission) */
  setVerifyLimits(maxBars: number, threshold: number): void;
  /** the Host pause's refusal, null when the Host is not paused */
  hostPauseRefusal(): Error | null;
  /** Go cfg.LoadFile: this Cell's file config (the Host file over a named Cell's) — throws its refusal */
  loadFile(): Config;
  /** Go cfg.CrossCellConflict: why proposed conflicts with another serving Cell's live mapping ("" = none) */
  crossHubConflict(proposed: Plan): string;
  /** Go d.reportUserLanes */
  reportUserLanes(): void;
  /**
   * Whether the lane project's work item is bound to declares `exclusive: true` in this host's lane set (false when
   * it does not resolve). A bind writes no pin: the first claim pins the lane on the host that runs it.
   */
  laneExclusive(project: string, lane: string): Promise<boolean>;
  /** the heartbeat's live jobs (FLEET, dev.31): this Cell's GET /status rows projected (engine/live.ts) */
  liveJobs(): Promise<api.MachineLiveJob[]>;
  /** the heartbeat's live slots: this Cell's job ceiling, held and pending slots, its task limit and running tasks */
  liveSlots(): Promise<api.MachineLiveSlots>;
  /** the capability ids this host's checks found (the live summary's) */
  liveCapabilities(): string[];
  /** Go applyHeartbeat's `go d.queryLoop(d.runCtx)`: the machine face became available (E6 starts E3's queryLoop) */
  startQueries(): void;
  /** the daemon log (Go fmt.Fprintf(os.Stderr, …)); one line, no newline */
  log(line: string): void;
  /**
   * the runtime's check of every held record after a rotation the AIHub forced (dev.31 ROTDRAIN,
   * RuntimeFacade.reverifyHeld): the number released as gone (CORE-404); rejects when the runtime stopped first
   */
  reverifyHeld(): Promise<number>;
  /** the profile of another serving Cell of this Host whose AIHub address normalizes to server ("" = none) */
  serverHolder(server: string): string;
  /**
   * has the Host stop this Cell and start it again from its file (an AIHub address change, once idle): the server is
   * captured at assembly by the hub client, the heartbeat and the git remote, so a fresh runtime takes the new one.
   * Returns at once; the Host runs it after the caller's turn
   */
  reinstall(cause: string): void;
}

/** The forced rotation's timing (drain.ts switchIfRejected / rotationTick; tests shorten it). */
export interface RotationTiming {
  /** while a rotation waits on held work, how often the tick asks the AIHub whether it still takes the old key */
  probeEveryMs: number;
  /** how long one probe waits for the AIHub */
  timeoutMs: number;
}

/** Go keyCheckMemo: one successful identity check (the digest of server and key, never the key). */
export interface KeyCheckMemo {
  digest: string;
  user: string;
  atMs: number;
}

/** Go heartbeatState. */
export interface HeartbeatState {
  /** "ok", "error: …", "" before the first beat */
  last: string;
  /** the Hub user the hub answered for this Cell's credential */
  operator: string;
  /** the last Hub failure, "" after the next success */
  degraded: string;
  /** a Hub-user mismatch a heartbeat revealed (sticky) */
  identity: string;
  /** the last receipt's telemetry_version (0 = none: an AIHub that takes no live summary, or no receipt yet) */
  telemetry: number;
  /** the (state, step, question) key of the live summary the last beat carried; null = none carried yet */
  liveKey: string | null;
}

/** The live summary's early-beat timing (heartbeat.ts; tests shorten it). */
export interface LiveTiming {
  /** a change is sent this long after it was seen, and never sooner than this long after the previous beat */
  debounceMs: number;
  /** how often the loop reads the live key between beats */
  watchEveryMs: number;
}

/** CellCore's construction: the assembled Cell's config (Go Config fields) and its ports. */
export interface HubCoreOptions {
  /** Go cfg.Profile */
  profile: string;
  /** Go cfg.ConfigPath: the Cell's file */
  configPath: string;
  /** Go cfg.DataDir: cells/<profile> */
  dataDir: string;
  /** Go cfg.Server as configured */
  server: string;
  /** Go cfg.MachineID */
  machineID: string;
  /** Go cfg.Launcher */
  launcher: string;
  /** Go cfg.HeartbeatEvery (≤ 0 = disabled) */
  heartbeatEveryMs: number;
  /** Go cfg.WorkflowsDir: the built-in lanes ("" = none) */
  workflowsDir: string;
  /** Go cfg.FlagPinned: keys an explicit launch flag pins */
  flagPinned?: ReadonlySet<string>;
  /** Go cfg.StartupFile: the file-only baseline the Cell started from */
  startupFile: Config;
  /** Go cfg.APIKey after assembly: the effective credential */
  apiKey: string;
  /** Go cfg.PendingAPIKey */
  pendingAPIKey: string;
  /** a verified AIHub address change waiting for the Cell to go idle ("" = none; assembleCellIdentity) */
  pendingServer?: string;
  /** Go cfg.FileAPIKey: a file credential differing from the effective one ("" = none) */
  fileAPIKey: string;
  /** Go cfg.ExecutionDisabled at assembly ("" = open) */
  execDisabled: string;
  /** Go cfg.CellMaxConcurrentJobs */
  hubMaxConcurrentJobs: number;
  /** Go d.maxConfigured at start */
  maxConfigured: number;
  /** Go cfg.Daemon.CommandPath at start */
  commandPath: string;
  /** the face state at start (initialFace) */
  face: MachineFaceState;
  ports: HubPorts;
}

/** One Cell's face state (see the file header). */
export class HubCore {
  readonly profile: string;
  readonly configPath: string;
  readonly dataDir: string;
  readonly server: string;
  readonly machineID: string;
  readonly launcher: string;
  readonly heartbeatEveryMs: number;
  readonly workflowsDir: string;
  readonly flagPinned: ReadonlySet<string>;
  readonly startupFile: Config;
  readonly fileAPIKey: string;
  readonly ports: HubPorts;

  /** Go d.machineKey / d.publicKeyB64 (set once the Cell's Run loaded it: setMachineKey) */
  machineKey: MachineKey | null = null;
  /** Go d.effectiveKey */
  effectiveKey: string;
  /** Go d.pendingKey */
  pendingKey: string;
  /** the AIHub address (normalized) the Cell moves to once idle ("" = none) */
  pendingServer: string;
  /** the address change was written and the Host is restarting this Cell: admissions stay refused until it stops */
  serverSwitching = false;
  /** Go d.connNotice */
  connNotice = '';
  /** Go d.keyCheck */
  keyCheck: KeyCheckMemo | null = null;
  /** Go d.admitting */
  admitting = 0;
  /** Go d.hb */
  readonly hb: HeartbeatState = { last: '', operator: '', degraded: '', identity: '', telemetry: 0, liveKey: null };
  /** the live summary's early-beat timing (ARCH-TELEMETRY §2.2: 5 s; the key read every 2 s) */
  liveTiming: LiveTiming = { debounceMs: 5_000, watchEveryMs: 2_000 };
  /** dev.31 ROTDRAIN: the persisted mark (effective-connection.json reverify_held) — a forced switch's check is due */
  reverifyHeld = false;
  /** the forced rotation's timing: a probe or a check at most every 10 s, each probe bounded by 10 s */
  rotationTiming: RotationTiming = { probeEveryMs: 10_000, timeoutMs: 10_000 };
  /** the earliest time (ms) the tick runs its next probe or check */
  rotationNextAt = 0;
  /** a probe or a check is under way (the tick never starts a second one) */
  rotationBusy = false;
  /** Go d.face */
  face: MachineFaceState;
  /** Go d.execDisabled */
  execDisabled: string;
  /** Go d.cfg.CellMaxConcurrentJobs (as last applied) */
  hubMaxConcurrentJobs: number;
  /** Go d.maxConfigured */
  maxConfigured: number;
  /** Go d.commandPath */
  commandPath: string;
  /** Go d.lastAppliedFile */
  lastAppliedFile: Config;
  /** Go d.reloadStatus (GET /status's reload block) */
  reloadStatus: cli.ReloadStatus;
  /** Go d.reloadApplyMu: serializes a reload, adoptFileKey and the connection switch */
  readonly applyLock = new AsyncLock();

  constructor(opts: HubCoreOptions) {
    this.profile = opts.profile;
    this.configPath = opts.configPath;
    this.dataDir = opts.dataDir;
    this.server = opts.server;
    this.machineID = opts.machineID;
    this.launcher = opts.launcher;
    this.heartbeatEveryMs = opts.heartbeatEveryMs;
    this.workflowsDir = opts.workflowsDir;
    this.flagPinned = opts.flagPinned ?? new Set();
    this.startupFile = opts.startupFile;
    this.fileAPIKey = opts.fileAPIKey;
    this.ports = opts.ports;
    // Go daemon.go New :877-889
    this.effectiveKey = opts.apiKey;
    this.pendingKey = opts.pendingAPIKey;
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

/** Go daemon.go:1059-1068: the Cell's machine key is loaded; its hub client signs with it. */
export function setMachineKey(core: HubCore, mk: MachineKey): void {
  core.machineKey = mk;
  core.ports.hub.setMachineIdentity(core.machineID, mk.key);
}
