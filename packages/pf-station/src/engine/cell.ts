// cell.ts — one Cell's engine (Go daemon.Daemon): New's assembly in Go's order (the live state, the runtime config,
// the step-agent dir, the spawner, the driver starter, the queue and modes, the leases and the heavy-run admission,
// the analysis face and the task manager, the runtime, observe), Run's start (the sweeps, the runtime and observe
// loops, the restart reconciliation, the queue replay, the task recovery, the tickers, the heartbeat) and the
// shutdown in the W72 order. The station's routes reach a Cell through the views built here (jobsCell, the step and
// analysis ports, the Cell face's ports). Go: internal/polyforge/daemon/{daemon.go,shutdown.go,tasks.go newTaskManager}.
// (polyforge#286 dev.29 E6)
//
// Not ported (cut-list): the decision feed (D1), summarize (D4), model health (Y1), the observer registration (E-1),
// the retired-env events (E-3), the per-Cell socket (one station socket, E0).

import { dirname, join } from 'node:path';
import { AihubClient, type ReadyItem } from '@polyforge/pf-core/aihub';
import { DefaultProfile, LiveState, Plan, normalizeServer, type Config as FileConfig } from '@polyforge/pf-core/config';
import { protocol, wistatus, type api, type cli } from '@polyforge/pf-core/contract';
import type { capsule } from '@polyforge/pf-core';
import { PfError } from '@polyforge/pf-core/errors';
import { workflow } from '@polyforge/pf-core';
import { classifyExitFacts, start as startDriver, type StartConfig } from '@polyforge/pf-engine/driver/loop';
import { newObserve, DefaultRevalidateEvery, EvQueueFetchDenied, EvUserLaneRefused, type Handle as ObserveHandle, type Observe } from '@polyforge/pf-engine/observe';
import { sweepAskpass, sweepCarrierTemps } from '@polyforge/pf-engine/gitops';
import { ErrClaimClosed, bundleKey, fill, isClaimDeferred, laneSet, newRuntime, runtimeFacade, type Runtime } from '@polyforge/pf-engine/runtime/core';
import { CauseOperatorAttach, lifecycleCause, recoverLifecycle, terminateAgentHandle } from '@polyforge/pf-engine/runtime/recover';
import { PublicLanes, cellPins, sweepAdoptResidue } from '@polyforge/pf-engine/runtime/scene';
import {
  claudeConfigDir,
  defaultSpawner,
  liveTranscript,
  locateTranscript,
  nodeCompileCacheDir,
  stepAgentDir,
  stepAgentSessionsDir,
  syncStepAgentDir,
  syncSubagentTranscripts,
} from '@polyforge/pf-engine/runtime/spawn';
import { StateDone, StatePaused, StateRunning, StateSealing, type Config as RuntimeConfig } from '@polyforge/pf-engine/runtime/state';
import type { driver, runtime } from '@polyforge/pf-engine/seams';
import type { CellTarget } from '@polyforge/pf-engine/runtime/proc';
import { Queue, Registry, type Defaults } from '@polyforge/pf-engine/supervise';
import { ExecRunner, Store, type Manager, type Slots } from '@polyforge/pf-engine/task';
import type { TokenRegistry } from '@polyforge/pf-engine/token';
import { AnalysisFace, newTaskManager } from '../analysis/index.ts';
import {
  AlertPatrol,
  CascadePatrol,
  CellCore,
  beginAdmit,
  degradedReason,
  drainRefusal,
  executionDisabled as coreExecDisabled,
  heartbeatLoop,
  initialFace,
  loadOrCreateMachineKey,
  maybeSwitchConnection,
  pendingChange,
  readChosenRole,
  rotationTick,
  setMachineKey,
  startRotation,
  type CellHub,
  type CellPorts,
} from '../cells/index.ts';
import { announceRestart, claimRepoNames, engineFunctions, laneOf, lanesOf, recordSubmitRejected, warnMissingClones, type JobsCell } from '../jobs/index.ts';
import { SessionClaims } from '../jobs/sessionclaim.ts';
import {
  HeavyLeases,
  HostSlots,
  JobQueue,
  LeaseSnapCache,
  OriginAuto,
  SubmitWaits,
  VerifyQueue,
  cellAdmission,
  cellForge,
  dropReplay,
  intervalLeasesOf,
  jobsQueueOf,
  leaseHubOf,
  leaseJournalFile,
  loadDaemonState,
  newLeaseManagerIf,
  newModeCtl,
  persistModeQuietly,
  persistQueue,
  replaySubmitQueue,
  type LeaseManager,
  type ModeCtl,
  type ModesCell,
  type QEntry,
} from '../resources/index.ts';
import type { Cell } from '../routes/index.ts';
import {
  BuiltinAlertsScan, BuiltinBranchSweep, BuiltinFollowupSweep, BuiltinLandingBatches, BuiltinParentWrap, BuiltinPrepCascade, BuiltinPullReady, BuiltinRehearsal,
  BuiltinStallLocal, BuiltinStallWatch, HostCapabilities, Scheduler, followupSweep, landingBatches, modelWait, parentWrap, rehearsalTrigger, stallLocal, stallWatch,
  stuckJobs,
} from '../schedules/index.ts';
import { BuiltinReleaseGate, BuiltinReleaseTicket, ReleasePatrol } from '../release/patrol.ts';
import { BranchSweep } from '../schedules/branchsweep.ts';
import { capsuleLaneGraph, cellStepEnv, commandEnv, handoffUsage, recallSnapshot, stepFileSource, stepHubSink, type CellEnvSource, type StepCell } from '../step/index.ts';
import { capsuleWorkflow, execFaces, queryLoop, type WatchCell } from '../watch/index.ts';
import type { CellConfig } from './cellconfig.ts';
import { execDisabledNoWorkspace } from './cellconfig.ts';
import { liveJob, type LiveRow } from './live.ts';
import { stepMarkLog } from './stepmark.ts';

/** Go wipLimit: the waiting part of the shutdown (agent teardown, the WIP pushes, the runtime drain). */
export const wipLimitMs = 30_000;
/** Go obsDrainLimit: the shutdown's wait for the observe lane. */
export const obsDrainLimitMs = 10_000;
/** How long another host leaves a ready work item to its claimant's host when the Bundle's pull-ready names no head start. */
export const DefaultReporterGraceMinutes = 10;

/** Go Config.fill: the dispatcher tick, the auto-pull wave period, the observe poll. */
export const dispatchTickMs = 200;
export const drainIntervalMs = 5_000;
export const observePollMs = 500;

/** What a Cell reads off its Host (Go: the Host-bound Config fields and the Host's shared state). */
export interface HostServices {
  socketPath: string;
  tokens: TokenRegistry;
  hostSlots: HostSlots;
  taskSlots: Slots;
  admission: VerifyQueue;
  /** the Host-wide upgrade drain's refusal (null when not set) */
  upgradeDrainRefusal(): Error | null;
  /** the default Cell's live state (a named Cell reads the Host-only keys from it); null while it has none */
  defaultLive(): LiveState | null;
  /** the all-Cells target facts (Go liveCellTargets) */
  cellTargets(): readonly CellTarget[];
  /** stops the named Cell and starts it again from its file, after the caller's turn (an AIHub address change) */
  reinstallCell(profile: string, cause: string): void;
  /** Go mappingConflict(profile, proposed) */
  crossCellConflict(profile: string, proposed: Plan): string;
  /** Go cfg.LoadFile: the Cell's file config (the Host file over a named Cell's) */
  loadFile(profile: string): FileConfig;
  /** the station's environment (never a step's) */
  env: Readonly<Record<string, string | undefined>>;
  /** the owner's Pi variables every pi step and pi task carries (EngineOptions.piEnv); {} when none */
  piEnv(): Readonly<Record<string, string>>;
  /** the directory of the station's own pf ("" = unknown) */
  pfDir: string;
  /** the Host data dir (this host's lane confirmations live there) */
  dataDir: string;
  /** the Host's cache of public workflow versions (dev.31 REG-HOST), shared by every Cell */
  laneCache: workflow.LaneCache;
  /** the hashes every serving Cell's unfinished capsules pin: the cache never evicts them (read when it evicts) */
  pinnedHashes(): Promise<string[]>;
  log(line: string): void;
  now(): Date;
}

/** One Cell's assembled engine. It is the Router's Cell object (E0 Cell: profile). */
export class CellEngine implements Cell {
  readonly profile: string;
  readonly cfg: CellConfig;
  readonly host: HostServices;
  readonly hub: AihubClient;
  readonly live: LiveState;
  readonly modes: ModeCtl;
  readonly q: JobQueue;
  readonly waits = new SubmitWaits();
  readonly sup = new Registry();
  readonly rtCfg: RuntimeConfig;
  readonly leases: LeaseManager | null;
  readonly leaseSnaps = new LeaseSnapCache();
  readonly verifyQ: VerifyQueue;
  readonly core: CellCore;
  readonly analysis: AnalysisFace;
  /** the Cell's schedules: the built-in pull-ready and alert patrol among them */
  readonly schedules: Scheduler;
  /** the capabilities this host has, per mapped workspace (the pull's judgement and the heartbeat's) */
  readonly capabilities: HostCapabilities;
  /** when this Cell first saw each ready work item (the claimant's head start runs from it) */
  readonly #firstSeen = new Map<string, number>();
  readonly #claimHeld = new Map<string, string>();
  /** the operators of the hosts that are up, read at most once a minute (null: unknown) */
  #operatorsUp: { at: number; set: Set<string> | null } = { at: -Infinity, set: null };
  readonly #alerts: AlertPatrol;
  readonly #branchSweep: BranchSweep;
  readonly #cascade: CascadePatrol;
  /** the Cell's view of the AIHub workflow registry: the projects' installs and the pinned versions (dev.31 REG-HOST) */
  readonly publicLanes: PublicLanes;
  /** the work items sessions on this host hold by hand (no lane runs them) */
  readonly sessions: SessionClaims;
  readonly runCtl = new AbortController();
  /** the run's end: Run returned (Go e.stopped) */
  readonly stopped: Promise<void>;
  #stoppedResolve!: () => void;
  // assembled in assemble() (Go New), in this order
  rt!: Runtime;
  facade!: runtime.RuntimeFacade;
  obs!: Observe;
  tasks!: Manager;
  #obsDone: Promise<void> | null = null;
  #rtDone: Promise<void> | null = null;
  #timers: NodeJS.Timeout[] = [];
  #shutdown: Promise<void> | null = null;
  #queryLoop: Promise<void> | null = null;
  #dispatching = false;
  #waving = false;
  /** Go d.claiming: the claim tasks the dispatcher started, until they settle */
  readonly #claims = new Set<Promise<void>>();
  /** Go d.queueFetchDenied / yamlRefused / bundleRefused / userLaneRefused */
  #queueFetchDenied = false;
  readonly #yamlRefused = new Map<string, string>();
  readonly #bundleRefused = new Map<string, string>();
  readonly #userLaneRefused = new Map<string, string>();
  #python = '';
  #ready = false;

  private constructor(cfg: CellConfig, host: HostServices, chosenRole: string) {
    this.profile = cfg.profile;
    this.cfg = cfg;
    this.host = host;
    this.stopped = new Promise((res) => (this.#stoppedResolve = res));
    this.hub = new AihubClient(cfg.server, cfg.apiKey);
    const ns = (ms: number): bigint => BigInt(Math.round(ms * 1e6));
    const live = new LiveState(cfg.mapping, cfg.claudeBin, ns(cfg.supervision.stepTimeoutMs), ns(cfg.supervision.stallWindowMs));
    const f = cfg.startupFile;
    live.setAgentLanguage(f.daemon.agentLanguage);
    live.setTransientErrorPatterns(f.daemon.transientErrorPatterns);
    live.setModelErrorPatterns(f.daemon.modelErrorPatterns);
    live.setSlowModelMedianLatency(f.daemon.slowModelMedianLatency);
    live.setSlowModelP90Latency(f.daemon.slowModelP90Latency);
    if (cfg.profile !== DefaultProfile) live.setAgentLanguageFallback(() => host.defaultLive()?.getAgentLanguage() ?? '');
    live.setMemoryPolicy(f.memoryPolicy);
    live.setStepTiers(f.stepTiers);
    this.live = live;
    this.modes = newModeCtl();
    this.q = new JobQueue(cfg.maxConcurrent, () => this.occupiedSlots(), { now: () => host.now() });
    this.q.persist = (entries) => persistQueue(cfg.dataDir, entries);
    this.leases = newLeaseManagerIf(leaseHubOf(this.hub), join(cfg.dataDir, leaseJournalFile));
    this.verifyQ = host.admission;
    this.#slotCell = { profile: () => this.profile, executionDisabled: () => this.executionDisabled(), q: this.q };
    this.stepCell = this.#makeStepCell();
    this.publicLanes = new PublicLanes({
      hub: this.hub,
      cache: host.laneCache,
      dataDir: host.dataDir,
      workflowsDir: cfg.workflowsDir,
      keep: () => host.pinnedHashes(),
      log: (line) => host.log(line),
    });
    this.sessions = new SessionClaims({ dataDir: cfg.dataDir, hub: this.hub, machineID: () => this.cfg.machineID, log: (line) => host.log(line) });
    this.jobsCell = this.#makeJobsCell();
    this.rtCfg = {
      machineID: cfg.machineID,
      daemonSocket: cfg.socketPath,
      mapping: cfg.mapping,
      live,
      dataDir: cfg.dataDir,
      gitRemoteBase: cfg.gitRemoteBase,
      workflowsDir: cfg.workflowsDir,
      piBin: cfg.piBin,
      claudeBin: cfg.claudeBin,
      toolWindowMs: cfg.supervision.toolWindowMs,
      harnessRoot: cfg.harnessRoot,
      operatorAgentDir: cfg.operatorAgentDir,
      operatorAgentDirExplicit: cfg.operatorAgentDirExplicit,
      envSecrets: [cfg.apiKey],
      stepTiers: () => this.hostLive().getStepTiers(),
      publicLanes: this.publicLanes,
    };
    this.core = new CellCore({
      profile: cfg.profile,
      configPath: cfg.configPath,
      dataDir: cfg.dataDir,
      server: cfg.server,
      machineID: cfg.machineID,
      launcher: cfg.launcher,
      heartbeatEveryMs: cfg.heartbeatEveryMs,
      workflowsDir: cfg.workflowsDir,
      flagPinned: cfg.flagPinned,
      startupFile: cfg.startupFile,
      apiKey: cfg.apiKey,
      pendingAPIKey: cfg.pendingAPIKey,
      pendingServer: cfg.pendingServer ?? '',
      fileAPIKey: cfg.fileAPIKey,
      execDisabled: cfg.executionDisabled,
      cellMaxConcurrentJobs: cfg.cellMaxConcurrentJobs,
      maxConfigured: cfg.maxConcurrent,
      commandPath: f.daemon.commandPath,
      face: initialFace(chosenRole, cfg.launcher),
      ports: this.#cellPorts(),
    });
    this.analysis = new AnalysisFace({
      hub: this.hub,
      dataDir: cfg.dataDir,
      workflowsDir: cfg.workflowsDir,
      drainIntervalMs,
      slots: host.taskSlots,
      shuttingDown: () => this.modes.shuttingDown(),
      execDisabledRefusal: () => this.execDisabledRefusal(),
      drainRefusal: () => drainRefusal(this.core),
      workspaceFor: (project) => this.plan().workspaceFor(project),
      laneOf: (project, bundle, pin) => laneOf(this.jobsCell, project, bundle, pin ?? null),
      lanesOf: (project) => lanesOf(this.jobsCell, project),
      claimRepoNames: (wi, project) => claimRepoNamesOf(this.hub, wi, project),
      jobHeld: (wi) => this.q.isRunning(wi) || this.q.isPending(wi),
      log: (line) => host.log(line),
      now: () => host.now(),
      roundHub: this.hub instanceof AihubClient ? this.hub : null,
    });
    this.#alerts = new AlertPatrol(this.hub, (line) => host.log(line));
    this.capabilities = new HostCapabilities(host.env, (line) => host.log(line), () => host.now().getTime());
    this.#branchSweep = new BranchSweep({
      dataDir: cfg.dataDir, hub: this.hub, log: (line) => host.log(line), now: () => host.now(),
      projects: () => this.#planOr((pl) => pl.projects(), []),
    });
    this.#cascade = new CascadePatrol(this.hub, () => this.#planOr((pl) => pl.projects(), []), (line) => host.log(line));
    const release = new ReleasePatrol({
      hub: this.hub,
      projects: () => this.#planOr((pl) => pl.projects(), []),
      workspaceFor: (project) => this.plan().workspaceFor(project),
      log: (line) => host.log(line),
      now: () => host.now().getTime(),
    });
    const submitHere = async (wi: string): Promise<void> => {
      if (!(await this.q.enqueueIf({ workItemID: wi, priority: '', origin: { kind: OriginAuto } as protocol.Origin }, () => !this.modes.shuttingDown()))) {
        throw new Error(`submit ${wi}: this Cell is shutting down`);
      }
    };
    this.schedules = new Scheduler({
      dataDir: cfg.dataDir,
      workflowsDir: cfg.workflowsDir,
      projects: () => this.#planOr((pl) => pl.projects(), []),
      workspaceFor: (project) => this.plan().workspaceFor(project),
      workspaces: () => this.#planOr((pl) => pl.workspaces(), []),
      hub: this.hub,
      builtins: {
        [BuiltinPullReady]: () => this.#wave(),
        [BuiltinAlertsScan]: () => this.#alerts.look(),
        [BuiltinBranchSweep]: () => this.#branchSweep.run(),
        [BuiltinPrepCascade]: async () => {
          await this.#cascade.look();
        },
        [BuiltinReleaseTicket]: () => release.file(),
        [BuiltinReleaseGate]: () => release.gate(),
        [BuiltinLandingBatches]: landingBatches({
          dataDir: cfg.dataDir,
          workflowsDir: cfg.workflowsDir,
          hub: this.hub,
          epicLanes: (project) => laneSet(this.rt, project).runnable().lanes.filter((l) => l.epic && l.childrenBranch !== ''),
          log: (line) => host.log(line),
        }),
        [BuiltinFollowupSweep]: followupSweep({ hub: this.hub, log: (line) => host.log(line) }),
        [BuiltinParentWrap]: parentWrap({ hub: this.hub, log: (line) => host.log(line) }),
        [BuiltinRehearsal]: rehearsalTrigger({
          dataDir: cfg.dataDir,
          workflowsDir: cfg.workflowsDir,
          hub: this.hub,
          workspaceFor: (project) => this.#planOr((pl) => pl.workspaceFor(project), ''),
          capabilities: async (ws) => {
            if (this.capabilities.facts(ws).have === null) await this.capabilities.refresh(ws);
            return this.capabilities.facts(ws);
          },
          env: host.env,
          log: (line) => host.log(line),
          now: () => host.now(),
        }),
        [BuiltinStallWatch]: stallWatch({ hub: this.hub, machineID: () => cfg.machineID, log: (line) => host.log(line) }),
        [BuiltinStallLocal]: stallLocal(
          modelWait({
            hub: this.hub,
            dataDir: cfg.dataDir,
            machineID: () => cfg.machineID,
            projects: () => this.#planOr((pl) => pl.projects(), []),
            workspaceFor: (project) => this.plan().workspaceFor(project),
            enqueue: submitHere,
            log: (line) => host.log(line),
          }),
          stuckJobs({
            hub: this.hub,
            jobs: () => this.facade.list().filter((ji) => ji.state === StateRunning).map((ji) => ({
              workItem: ji.workItem, slug: ji.slug, project: ji.project, capsuleDir: ji.capsuleDir, sessionFingerprint: ji.sessionFingerprint,
              transcript: ji.transcript, live: ji.agent !== null,
            })),
            waiting: async (job) => {
              if (this.verifyQ.queuedFor(job.workItem)) return 'queued for a heavy-run slot';
              if (this.leases?.queuedFor(job.workItem)) return 'queued for the landing lock';
              const face = (await execFaces(this.jobsCell, host.now())).get(job.workItem);
              return face !== undefined && (face.retryInMs > 0 || face.retryCause !== '') ? `retry backoff (${face.retryCause})` : '';
            },
            lastWork: async (wi) => (await this.obs.activities()).get(wi)?.lastWorkAt,
            workspaceFor: (project) => this.plan().workspaceFor(project),
            wallMinutes: async (dir, step) => Number((await capsuleWorkflow(dir))?.step(step)?.wallMinutes ?? 0),
            kill: async (wi, boundMs) => {
              try {
                await terminateAgentHandle(this.facade.info(wi)?.agent ?? null, boundMs);
                return true;
              } catch {
                return false;
              }
            },
            saveWIP: (signal, wi) => this.facade.saveTaskWIP(signal, wi),
            log: (line) => host.log(line),
            now: () => host.now().getTime(),
          }),
        ),
      },
      submit: submitHere,
      env: host.env,
      log: (line) => host.log(line),
      now: () => host.now().getTime(),
      admit: () => this.#ready && !this.modes.shuttingDown(),
      workspaceConfig: (project) => this.facade.loadWorkspace(project),
    });
  }

  /** #planOr: f over the live mapping, or fallback while the Cell has none. */
  #planOr<T>(f: (pl: Plan) => T, fallback: T): T {
    try {
      return f(this.plan());
    } catch {
      return fallback;
    }
  }

  /**
   * Go New (daemon.go:616-1017): validates and assembles the Cell. Restart reconciliation is NOT run here — run()
   * does it once its loops are live. Rejects with the refusal (configuration or on-disk state).
   */
  static async assemble(cfg: CellConfig, host: HostServices, python: string): Promise<CellEngine> {
    // the installed lanes are the release's (J25): one the lane loader refuses refuses the start
    await checkInstalledLanes(cfg.workflowsDir);
    if (cfg.mapping === null || cfg.mapping.isEmpty()) {
      if (cfg.executionDisabled === '') cfg = { ...cfg, executionDisabled: execDisabledNoWorkspace };
    }
    // the machine face's start state: the persisted role choice (E5's order: identity first, then the face)
    const d = new CellEngine(cfg, host, await readChosenRole(cfg.dataDir));
    d.#python = python;
    const rtCfg = d.rtCfg;
    fill(rtCfg);
    await syncStepAgentDir(rtCfg);
    const spawner = defaultSpawner(rtCfg, { tokens: host.tokens, cell: cfg.profile });
    rtCfg.agentStarter = (signal, inp) => d.#startAgent(signal, inp);
    rtCfg.eventTap = (wi, kind, body) => d.#append(wi, kind, body);
    rtCfg.stepEnv = () => cellStepEnv(d.envSource());
    // a step starts from the environment the station handed its engine (mise's shims on its PATH), as a task does
    rtCfg.baseEnv = () => host.env;
    // 设置 › Harness › 环境变量: the owner's Pi variables, read at each pi step's spawn (a claude step reads settings.json)
    rtCfg.piEnv = () => host.piEnv();
    rtCfg.executionDisabled = () => d.executionDisabled();
    rtCfg.rotationReverify = () => d.core.reverifyHeld; // ROTDRAIN: a forced key rotation's check is due
    rtCfg.cancelRequested = (wi, intent) => void d.#cancelAnsweredWorkItem(wi, intent);
    rtCfg.releaseMonitor = async (wi) => {
      await d.obs?.release(wi);
    };
    rtCfg.recallTopK = cfg.recallTopK;
    rtCfg.memoryRecall = recallSnapshot(d.hub);
    let revalidateEveryMs = cfg.supervision.revalidateEveryMs;
    if (revalidateEveryMs === 0) revalidateEveryMs = DefaultRevalidateEvery;
    rtCfg.sessionRevalidateEveryMs = revalidateEveryMs;
    // polyforge#72: the Cell's persisted pending-analysis queue, loaded before the face serves
    await d.analysis.load();
    d.tasks = newTaskManager(d.analysis, {
      store: new Store(cfg.dataDir),
      runner: new ExecRunner({
        piBin: cfg.piBin,
        claudeBin: () => d.live.getClaudeBin(),
        claudeConfigDir: claudeConfigDir(),
        piAgentDir: stepAgentDir(rtCfg),
        daemonID: cfg.machineID,
        socketPath: cfg.socketPath,
        cell: cfg.profile,
        tokens: host.tokens,
        envSecrets: () => [d.core.effectiveKey],
        nodeCompileCacheDir: nodeCompileCacheDir(cfg.dataDir),
        baseEnv: () => host.env,
        piEnv: () => host.piEnv(),
        // a task's failures are classified by the step's own rules (G9FIX), the Host's live added patterns included
        classify: (f) => classifyExitFacts(f, d.#textRules()),
      }),
      resolve: async (project) => (await d.facade.taskModels(project))[0],
      limits: () => d.liveLimits(),
      now: () => host.now(),
    });
    const rtMsgs = new Queue<protocol.RTMsg>();
    const obMsgs = new Queue<protocol.OBMsg>();
    d.rt = newRuntime(rtCfg, d.hub, spawner, rtMsgs, obMsgs, { lifecycle: recoverLifecycle, tokens: host.tokens });
    d.facade = runtimeFacade(d.rt);
    const sessionsRoot = stepAgentSessionsDir(rtCfg);
    d.obs = await newObserve({
      rt: rtMsgs,
      ob: obMsgs,
      agent: (wi) => d.#agentOf(wi),
      dataDir: cfg.dataDir,
      pollIntervalMs: observePollMs,
      locateLive: (capsuleDir, spawnAt, harness, session) => locateTranscript(sessionsRoot, claudeConfigDir(), capsuleDir, spawnAt ?? null, harness, session),
      syncSubagents: (capsuleDir) => syncSubagentTranscripts(claudeConfigDir(), capsuleDir),
      sessionVerify: d.hub,
      registry: d.sup,
      modelErrorGraceMs: cfg.supervision.modelErrorGraceMs,
      driverStallMs: cfg.supervision.stallWindowMs,
      liveLimits: () => d.liveLimits(),
      sessionRevalidateEveryMs: revalidateEveryMs,
      now: () => host.now(),
      // a run sent back to draft (its goal or acceptance moved) is analyzed again on this station
      finished: (wi, reason) => {
        if (reason === wistatus.StatusDraft) void d.analysis.replan(wi).catch((err: unknown) => host.log(`daemon: replan analysis of ${wi}: ${(err as Error).message}`));
      },
    });
    // the persisted auto switch; an explicit --auto overrides it (Run persists the override under the lock)
    await loadDaemonState({ dataDir: cfg.dataDir, modes: d.modes });
    if (cfg.auto !== null && cfg.auto !== d.modes.auto()) d.modes.setAuto(cfg.auto);
    return d;
  }

  // ---- the views other lanes read ------------------------------------------------------------------------------

  /** Go hostLive: the default Cell's live state for a named Cell (the Host-only keys), this Cell's own otherwise. */
  hostLive(): LiveState {
    if (this.profile !== DefaultProfile) return this.host.defaultLive() ?? this.live;
    return this.live;
  }

  /** Go d.plan(): the live workspace mapping. */
  plan(): Plan {
    return this.live.getMapping();
  }

  /** Go liveLimits: the current supervision defaults (ms; a negative stall window disables). */
  liveLimits(): Defaults {
    const ms = (ns: bigint): number => Number(ns) / 1e6;
    const s = this.cfg.supervision;
    const h = this.hostLive();
    return {
      silenceMs: s.silenceWindowMs,
      toolMs: s.toolWindowMs,
      stepTimeoutMs: ms(this.live.getStepTimeout()),
      driverStallMs: ms(this.live.getStallWindow()),
      modelErrorGraceMs: s.modelErrorGraceMs,
      slowModelMedianLatencyMs: ms(h.getSlowModelMedianLatency()),
      slowModelP90LatencyMs: ms(h.getSlowModelP90Latency()),
    };
  }

  /** Go SupervisionConfig.limits: the static bounds. */
  #limits(): Defaults {
    const s = this.cfg.supervision;
    return { silenceMs: s.silenceWindowMs, toolMs: s.toolWindowMs, stepTimeoutMs: s.stepTimeoutMs, modelErrorGraceMs: s.modelErrorGraceMs };
  }

  /** Go textRules. */
  #textRules(): driver.TextRules {
    const h = this.hostLive();
    return { transient: h.getTransientErrorRules(), model: h.getModelErrorRules() };
  }

  /** Go executionDisabled. */
  executionDisabled(): string {
    return coreExecDisabled(this.core);
  }

  /** Go execDisabledRefusal: DAEMON-409 while the Cell's execution plane is closed. */
  execDisabledRefusal(): Error | null {
    const why = this.executionDisabled();
    if (why === '') return null;
    return new PfError('DAEMON-409', `execution is disabled on this Cell: ${why} — nothing was started; queries, cancel and running work go on`);
  }

  /** The Cell's step-environment source (E1). */
  envSource(): CellEnvSource {
    return {
      commandPath: () => this.core.commandPath,
      pfDir: this.host.pfDir,
      python: this.#python,
      profile: this.profile,
      server: this.cfg.server,
      configPath: this.cfg.configPath,
      cellTargets: () => this.host.cellTargets(),
      containerEngine: this.cfg.containerEngine,
      apiKey: () => this.core.effectiveKey,
      env: this.host.env,
    };
  }

  /** Go d.commandEnv: the station's git/gh environment (as KEY=VALUE lines). */
  commandEnvLines(): string[] {
    return Object.entries(commandEnv(this.envSource())).map(([k, v]) => `${k}=${v}`);
  }

  /** The services E2's job routes, E3's watch face and E7 read (one object per Cell, as Go's one Daemon). */
  readonly jobsCell: WatchCell;

  #makeJobsCell(): WatchCell {
    const self = this;
    return {
      get rt() {
        return self.facade;
      },
      hub: this.hub,
      get machineID() {
        return self.cfg.machineID;
      },
      get harnessRoot() {
        return self.rtCfg.harnessRoot ?? '';
      },
      get workflowsDir() {
        return self.cfg.workflowsDir;
      },
      plan: () => this.plan(),
      installedLanes: () => this.publicLanes.known(),
      publicLaneDir: (name: string, hash: string) => this.publicLanes.cachedDir(name, hash),
      runSignal: () => this.runCtl.signal,
      shuttingDown: () => this.modes.shuttingDown(),
      drainRefusal: () => drainRefusal(this.core),
      beginAdmit: () => beginAdmit(this.core),
      execDisabledRefusal: () => this.execDisabledRefusal(),
      queue: jobsQueueOf(this.q, this.waits, () => this.dispatch()),
      sessions: this.sessions,
      get obs() {
        return self.obs;
      },
      statusJobs: async () => (await this.statusJobs())[0],
      leaseSnaps: this.leaseSnaps,
      face: () => (this.core.machineKey === null ? null : this.hub),
      faceAvailable: () => faceAvailableOf(this.core),
      locateTranscript: (capsuleDir, entries) => liveTranscript(stepAgentSessionsDir(this.rtCfg), claudeConfigDir(), capsuleDir, entries),
    } as WatchCell;
  }

  /** E1's step face services. */
  readonly stepCell: StepCell;

  #makeStepCell(): StepCell {
    return {
    info: (wi) => {
      const ji = this.facade.info(wi);
      return ji === null ? null : { workItem: ji.workItem, slug: ji.slug, project: ji.project, capsuleDir: ji.capsuleDir };
    },
    hub: this.hub,
    checkLease: (signal, wi, repo) => intervalLeasesOf(this.leases).check(signal, wi, repo),
    apiKey: () => this.core.effectiveKey,
    locateTranscript: (capsuleDir, entries) => liveTranscript(stepAgentSessionsDir(this.rtCfg), claudeConfigDir(), capsuleDir, entries),
    heavy: new HeavyLeases(this.verifyQ, {
      onWait: (d, waiting) => this.sup.link(d.wi).fact({ kind: 'step_heavy_wait', step: d.step, spawnN: d.spawn, waiting }),
    }),
    };
  }

  /** Go occupiedSlots: the work items holding a concurrency slot. */
  occupiedSlots(): Set<string> {
    const live = new Set<string>();
    if (!this.facade) return live;
    for (const ji of this.facade.list()) {
      if (ji.state === StatePaused) continue;
      if (this.verifyQ.queuedFor(ji.workItem)) continue;
      live.add(ji.workItem);
    }
    return live;
  }

  /** E5's CellPorts (the runtime pieces Go's *Daemon held). */
  #cellPorts(): CellPorts {
    const host = this.host;
    return {
      hub: this.hub as unknown as CellHub,
      newHub: (server, apiKey, timeoutMs) => new AihubClient(server, apiKey, timeoutMs === undefined ? {} : { timeoutMs }) as unknown as CellHub,
      live: this.live,
      jobs: () => (this.facade ? this.facade.list().map((j) => ({ workItem: j.workItem, project: j.project, state: j.state })) : []),
      queue: {
        lenQueued: () => this.q.lenQueued(),
        lenPending: () => this.q.lenPending(),
        idle: () => this.q.idle(),
        maxConcurrent: () => this.q.maxConcurrent(),
        setMaxConcurrent: (n) => this.q.setMaxConcurrent(n),
      },
      runningSlots: () => this.occupiedSlots().size,
      // Go d.tasks.Summarize().Running, read synchronously: this Cell's admitted tasks not yet done
      runningTasks: () => this.analysis.tasksHeld(),
      tasksHeld: () => this.analysis.tasksHeld(),
      heartbeatMode: () => this.modes.heartbeatMode(),
      hostSlots: { max: () => host.hostSlots.max(), setMax: (n) => host.hostSlots.setMax(n), setTaskMax: (n) => host.taskSlots.setMax(n) },
      setVerifyLimits: (bars, threshold) => this.verifyQ.setLimits(bars, threshold),
      upgradeDrainRefusal: () => host.upgradeDrainRefusal(),
      loadFile: () => host.loadFile(this.profile),
      crossCellConflict: (plan) => host.crossCellConflict(this.profile, plan),
      reportUserLanes: () => void this.reportUserLanes(),
      laneBinding: (project, bundle) => this.laneBinding(project, bundle),
      liveJobs: () => this.liveJobs(),
      liveSlots: () => this.liveSlots(),
      liveCapabilities: () => this.capabilities.all(),
      startQueries: () => {
        if (this.#queryLoop === null && !this.runCtl.signal.aborted) this.#queryLoop = queryLoop(this.jobsCell, this.runCtl.signal).catch(() => {});
      },
      log: (line) => host.log(line),
      reverifyHeld: () => this.facade.reverifyHeld(this.runCtl.signal),
      serverHolder: (server) => {
        for (const t of host.cellTargets()) {
          if (t.profile === this.profile) continue;
          try {
            if (normalizeServer(t.server) === server) return t.profile;
          } catch {
            // a Cell with no valid server holds none
          }
        }
        return '';
      },
      reinstall: (cause) => host.reinstallCell(this.profile, cause),
    };
  }

  /** One durable event (Go d.obs.Events().Append, errors dropped: the log closes with the observe lane). */
  async #append(wi: string, kind: string, body: unknown): Promise<void> {
    try {
      await this.obs?.events().append(wi, kind, body);
    } catch {
      // the events log closed with the observe lane (a late tap after the shutdown)
    }
  }

  // ---- the driver starter (Go New's AgentStarter → driver.Start) ----------------------------------------------

  /** Go agentOf: the live driver handle and the per-WI facts observe's monitor needs (sync). */
  #agentOf(wi: string): [ObserveHandle | null, { workItem: string; capsuleDir: string; git: runtime.JobInfo['git'] }] | null {
    const ji = this.facade?.info(wi);
    if (!ji || ji.agent === null) return null;
    const h = ji.agent as unknown as Partial<ObserveHandle>;
    if (typeof h.exit !== 'function') return null;
    return [ji.agent as unknown as ObserveHandle, { workItem: ji.workItem, capsuleDir: ji.capsuleDir, git: ji.git }];
  }

  async #startAgent(signal: AbortSignal, inp: runtime.AgentStartInput): Promise<runtime.AgentHandle> {
    const wi = inp.wi ?? '';
    const capsuleDir = inp.capsuleDir ?? '';
    const sc: StartConfig = {
      wi,
      capsuleDir,
      bundleName: inp.bundleName ?? '',
      sessionHandle: inp.sessionHandle ?? '',
      spawnN: inp.spawnN ?? 0,
      spawner: inp.spawner ?? null,
      compose: inp.compose ?? null,
      epicChildren: inp.epicChildren ?? null,
      ticketSpec: inp.ticketSpec ?? null,
      replanned: inp.replanned ?? false,
      enterWrapping: inp.enterWrapping ?? null,
      params: inp.params ?? null,
      interrupted: interruptedFromCause(inp.interruptedCause ?? ''),
      stepEnded: inp.stepEnded ?? null,
      // FLEET (dev.31): every dispatch end sums its transcripts' tokens into the local dispatch_ended event — the
      // hand-off header's reading, so a completed dispatch's two numbers are one
      dispatchUsage: (step, n) => handoffUsage(this.stepCell.locateTranscript, capsuleDir, step, n),
      claudeConfigDir: claudeConfigDir(),
      log: stepMarkLog(this.obs.events(), this.hub, () => this.cfg.machineID, (line) => this.host.log(line)),
      link: this.sup.link(wi),
      limits: this.#limits(),
      limitsFunc: () => this.liveLimits(),
      textRulesFunc: () => this.#textRules(),
      admission: cellAdmission(this.verifyQ),
      hubWrites: stepHubSink(this.hub, async (project, lane) => (await this.laneBinding(project, lane)).pin,
        async (step) => stepFileSource(this.hub, wi, ((await capsuleLaneGraph(capsuleDir))?.hubAttrs(step) ?? []).includes(wistatus.ClaimForKey))),
      forge: cellForge({ commandEnv: () => this.commandEnvLines(), leases: intervalLeasesOf(this.leases), wi, capsuleDir }),
      intervalLeases: intervalLeasesOf(this.leases),
      language: () => this.live.getAgentLanguage(),
    };
    return startDriver(signal, sc);
  }

  /** Go cancelAnsweredWorkItem: the hub's cancel door after an owner's cancel intent's blocked close. */
  async #cancelAnsweredWorkItem(wi: string, intent: capsule.CancelIntent): Promise<void> {
    try {
      await this.hub.do('POST', `/api/v1/work-items/${encodeURIComponent(wi)}/cancel`, { reason: intent.answer ?? '', question_id: intent.question_id ?? '' });
    } catch (err) {
      if ((err as { code?: string }).code === 'CORE-410') return;
      this.host.log(`daemon: ${wi}: the owner's cancel could not cancel the work item at the hub (it stays blocked; pf cancel finishes it): ${(err as Error).message}`);
    }
  }

  // ---- Run (Go daemon.go:1028-1231) ----------------------------------------------------------------------------

  /**
   * Go Run up to its serving point (hosted: no face of its own): the machine key, the sweeps, the runtime and
   * observe loops, the restart reconciliation, the queue replay, the task recovery, then the tickers and the
   * heartbeat. Rejects (and ends the Cell) when the reconciliation refuses: an operator fix.
   */
  async run(): Promise<void> {
    const log = this.host.log;
    let mk;
    try {
      mk = await loadOrCreateMachineKey(this.cfg.dataDir);
    } catch (err) {
      // a corrupt key refuses the start (an operator fix); it is never regenerated silently
      throw new NeedsOperatorError((err as Error).message, { cause: err });
    }
    setMachineKey(this.core, mk);
    // ROTDRAIN: a rotation whose old key the AIHub refuses switches before any record is reconciled with that key
    await startRotation(this.core);
    this.reportUserLanes();
    const gitRoot = join(this.cfg.dataDir, 'git');
    await sweepAskpass(gitRoot).catch((err) => log(`daemon: askpass sweep: ${(err as Error).message}`));
    await sweepCarrierTemps(gitRoot).catch((err) => log(`daemon: carrier temp sweep: ${(err as Error).message}`));
    await sweepAdoptResidue(this.cfg.dataDir).catch((err) => log(`daemon: adopt residue sweep: ${(err as Error).message}`));
    if (this.cfg.auto !== null) await persistModeQuietly({ dataDir: this.cfg.dataDir, modes: this.modes, log });
    const signal = this.runCtl.signal;
    this.#rtDone = this.facade.run(signal).catch((err) => log(`daemon: runtime loop: ${(err as Error).message}`));
    this.#obsDone = this.obs.run(signal).catch((err) => log(`daemon: observe lane: ${(err as Error).message}`));
    try {
      await this.facade.restart(signal);
    } catch (err) {
      // the runtime state is unreadable: stop without serving or persisting (it stays the truth for the next start)
      this.runCtl.abort();
      this.facade.close();
      this.#stoppedResolve();
      throw new NeedsOperatorError(`restart reconciliation failed: ${(err as Error).message}`, { cause: err });
    }
    await this.sessions.load();
    // off the start's path: an unreachable AIHub keeps the claims and checks them at the next start
    void this.sessions.reconcile();
    await replaySubmitQueue(this.#modesCell());
    await announceRestart(this.jobsCell);
    await this.tasks.recover().catch((err) => log(`daemon: task recovery: ${(err as Error).message}`));
    if (this.modes.shuttingDown()) return; // a shutdown arrived during the reconciliation: nothing to drive
    this.#ready = true;
    this.#timers.push(setInterval(() => this.#tick(), dispatchTickMs));
    void heartbeatLoop(this.core, signal).catch((err) => log(`daemon: heartbeat loop: ${(err as Error).message}`));
    this.schedules.start();
  }

  /** The Cell reached its serving point. */
  ready(): boolean {
    return this.#ready;
  }

  #modesCell(): ModesCell {
    return { dataDir: this.cfg.dataDir, modes: this.modes, q: this.q, rt: this.facade, obs: this.obs, log: this.host.log };
  }

  /** The dispatch tick (Go Run's dispatch.C case): the connection switch, the dispatch, the admission, the analysis. */
  #tick(): void {
    if (this.#dispatching || this.modes.shuttingDown()) return;
    this.#dispatching = true;
    void (async () => {
      try {
        void rotationTick(this.core); // ROTDRAIN: off the tick (a probe or a check at most every 10 s)
        await maybeSwitchConnection(this.core);
        this.dispatch();
        this.stepCell.heavy?.sweep();
        this.verifyQ.tick();
        await this.analysis.dispatch();
      } catch (err) {
        this.host.log(`daemon: dispatch tick: ${(err as Error).message}`);
      } finally {
        this.#dispatching = false;
      }
    })();
  }

  /** The auto-pull tick (Go Run's drain.C case). */
  async #wave(): Promise<void> {
    if (this.#waving || this.modes.shuttingDown()) return;
    this.#waving = true;
    try {
      await this.fetchAutoWave();
    } catch (err) {
      this.host.log(`daemon: auto-pull wave: ${(err as Error).message}`);
    } finally {
      this.#waving = false;
    }
  }

  // ---- the dispatcher (Go daemon.go:1358-1560) ------------------------------------------------------------------

  /** Go dispatch: starts pending entries into free slots; each claim runs on its own (never awaited here). */
  dispatch(): void {
    while (!this.modes.shuttingDown()) {
      const e = this.#takeNext();
      if (e === null) return;
      const p = this.#startEntry(e).catch((err) => this.host.log(`daemon: start ${e.workItemID}: ${(err as Error).message}`));
      this.#claims.add(p);
      void p.then(() => this.#claims.delete(p));
    }
  }

  /** Go takeNext: through the Host's two-level gate; nothing while execution is disabled. */
  #takeNext(): QEntry | null {
    if (this.executionDisabled() !== '') return null;
    return this.host.hostSlots.take(this.#slotCell);
  }

  readonly #slotCell: { profile(): string; executionDisabled(): string; readonly q: JobQueue };

  /** The Host gate's view of this Cell. */
  slotCell(): { profile(): string; executionDisabled(): string; readonly q: JobQueue } {
    return this.#slotCell;
  }

  /** Go startEntry: one taken entry's claim to its verdict; the entry settles; a waiting submit hears the outcome. */
  async #startEntry(e: QEntry): Promise<void> {
    const w = this.waits.take(e.workItemID);
    let err: unknown = null;
    try {
      await this.facade.start(this.runCtl.signal, e.workItemID, {
        origin: e.origin,
        models: e.models,
        onClaimed: () => w?.settle(null),
      } as runtime.StartOpts);
    } catch (x) {
      err = x;
    }
    const log = this.host.log;
    if (err !== null && isClaimDeferred(err)) {
      // the shutdown stopped the claim: the entry stays in flight on disk; the next start replays it
      w?.settle(err);
      return;
    }
    if (err !== null && causeChain(err).includes(ErrClaimClosed)) {
      await this.q.settle(e.workItemID).catch((serr) => log(`daemon: submit queue persist after ${e.workItemID}: ${(serr as Error).message}`));
      w?.settle(err);
      return;
    }
    const code = (err as { code?: string } | null)?.code ?? '';
    if (err !== null && code === 'DAEMON-503') {
      if (e.deferrals === 0) log(`daemon: start ${e.workItemID} deferred, will retry with backoff: ${(err as Error).message}`);
      this.q.requeue(e.workItemID);
      w?.settle(err);
      return;
    }
    const replayHeld = err !== null && code === 'DAEMON-409';
    if (replayHeld) {
      await dropReplay(this.#modesCell(), e, 'the work item is already held by this daemon (claiming-journal replay or kept record)');
    } else if (err !== null) {
      log(`daemon: start ${e.workItemID} failed: ${(err as Error).message}`);
    }
    await this.q.settle(e.workItemID).catch((serr) => log(`daemon: submit queue persist after ${e.workItemID}: ${(serr as Error).message}`));
    if (err !== null && !replayHeld) {
      await recordSubmitRejected(this.jobsCell, { workItemID: e.workItemID, submittedAt: new Date(e.submittedAt), origin: e.origin }, err);
    }
    w?.settle(err);
    if (e.origin.kind === OriginAuto && err === null) await warnMissingClones(this.jobsCell, e.workItemID, engineFunctions, log);
  }

  /**
   * Go fetchAutoWave: pulls the ready queue and enqueues what is claimable — only with auto on, never once shutting
   * down, never beyond the free slots, never while the Cell is degraded; the switch is re-checked before each enqueue.
   */
  async fetchAutoWave(): Promise<void> {
    if (!this.modes.admitAutoPull() || this.executionDisabled() !== '' || pendingChange(this.core) !== '') return;
    // A Cell degraded only by a failed AIHub round trip still reads the queue, claiming nothing: a refused credential
    // must surface as the denial event, and the heartbeat or a relayed call usually meets the 401 before a wave does.
    const degraded = degradedReason(this.core);
    if (degraded !== '' && degraded !== this.core.hb.degraded) return;
    let budget = this.q.freeSlots() - this.q.lenPending();
    if (degraded === '' && budget <= 0) return;
    const items: ReadyItem[] = [];
    let denied = false;
    const log = this.host.log;
    for (const project of this.plan().projects()) {
      try {
        await this.facade.loadWorkspace(project);
      } catch (lerr) {
        const msg = (lerr as Error).message;
        if (this.#yamlRefused.get(project) !== msg) {
          this.#yamlRefused.set(project, msg);
          log(`daemon: drain skips project ${JSON.stringify(project)} (nothing claimed): ${msg}`);
        }
        continue;
      }
      this.#yamlRefused.delete(project);
      let pis: ReadyItem[];
      try {
        pis = await this.hub.readyItems(project);
      } catch (err) {
        if (authDenied(err)) {
          denied = true;
          log(`daemon: auto-pull fetch denied: ready queue of project ${JSON.stringify(project)} refused authorization (${(err as Error).message})`);
          if (!this.#queueFetchDenied) {
            this.#queueFetchDenied = true;
            await this.#append('', EvQueueFetchDenied, { project, class: 'authorization', error: (err as Error).message });
          }
        }
        continue;
      }
      items.push(...pis);
    }
    if (!denied) this.#queueFetchDenied = false;
    if (degraded !== '') return;
    let badBundles = new Map<string, Error>();
    if (items.length > 0) {
      const pairs: [string, string, api.LanePin | null][] = [];
      for (const { item: it } of items) if (it.bundle_name) pairs.push([it.project, it.bundle_name, it.lane_pin ?? null]);
      badBundles = await this.facade.refusedBundles(pairs);
    }
    for (const key of [...this.#bundleRefused.keys()]) if (!badBundles.has(key)) this.#bundleRefused.delete(key);
    const now = this.host.now().getTime();
    const present = new Set(items.map((x) => x.item.id));
    for (const id of [...this.#firstSeen.keys()]) if (!present.has(id)) this.#firstSeen.delete(id);
    for (const id of [...this.#claimHeld.keys()]) if (!present.has(id)) this.#claimHeld.delete(id);
    const graces = new Map<string, number>();
    for (const project of new Set(items.map((x) => x.item.project))) {
      const graceText = await this.schedules.builtinParamFor(BuiltinPullReady, 'reporter_grace_minutes', project);
      const graceMin = graceText === '' ? NaN : Number(graceText);
      graces.set(project, (Number.isFinite(graceMin) && graceMin >= 0 ? graceMin : DefaultReporterGraceMinutes) * 60_000);
    }
    if (now - this.#operatorsUp.at >= 60_000) {
      let set: Set<string> | null = null;
      try {
        set = new Set(((await this.hub.listMachines()).machines ?? []).filter((m) => !m.stale && (m.operator_id ?? '') !== '').map((m) => m.operator_id!));
      } catch {
        set = null;
      }
      this.#operatorsUp = { at: now, set };
    }
    const ordered = workflow.readyOrder(items, (x) => ({ waitedBy: x.claim.waitedBy, priority: x.item.priority, createdAt: x.item.created_at }));
    for (const { item: it, facts, claim } of ordered) {
      if (!this.#firstSeen.has(it.id)) this.#firstSeen.set(it.id, now);
      let ws = '';
      try {
        ws = this.plan().workspaceFor(it.project);
      } catch {
        ws = '';
      }
      const caps = this.capabilities.facts(ws);
      const j = workflow.claimJudgement({
        heldBy: claim.heldBy, operator: this.core.hb.operator, reporter: it.reporter ?? '', claimFor: claim.claimFor, firstSeenMs: this.#firstSeen.get(it.id)!, nowMs: now,
        graceMs: graces.get(it.project) ?? DefaultReporterGraceMinutes * 60_000, operatorsUp: this.#operatorsUp.set, required: claim.capabilities, declared: caps.declared, have: caps.have,
      });
      if (!j.claim) {
        // AIHub's hold and a capability reason are said once per work item and reason; the head start passes by itself
        if ((claim.heldBy !== '' || claim.capabilities.length > 0) && this.#claimHeld.get(it.id) !== j.reason && !j.reason.startsWith('left to')) {
          this.#claimHeld.set(it.id, j.reason);
          log(`daemon: auto-pull leaves ${it.slug || it.id} to another host: ${j.reason}`);
        }
        continue;
      }
      if (budget === 0) break;
      const bundle = it.bundle_name;
      if (!bundle) continue; // registration tickets never execute
      // the content's facts: AIHub's content_facts (the ready queue's items view, polyforge#295)
      if ((!facts.acceptance || !facts.analysis || facts.analysis_unconfirmed) && requiresAcceptance(laneOf(this.jobsCell, it.project, bundle, it.lane_pin ?? null))) continue;
      const key = bundleKey(it.project, bundle, it.lane_pin ?? null);
      const berr = badBundles.get(key);
      if (berr !== undefined) {
        if (this.#bundleRefused.get(key) !== berr.message) {
          this.#bundleRefused.set(key, berr.message);
          log(`daemon: drain skips project ${JSON.stringify(it.project)}'s work items on bundle ${JSON.stringify(bundle)} (nothing claimed): ${berr.message}`);
        }
        continue;
      }
      if (this.q.isRunning(it.id) || this.q.isPending(it.id) || this.sessions.taking(it.id)) continue;
      // the drain check, the redo guard and the reservation are one synchronous step (Go: under drainGate); the plane
      // is re-read here too: an unbind may have closed it while the wave awaited the hub (polyforge#305 B8)
      if (drainRefusal(this.core) !== null || this.executionDisabled() !== '') return;
      if (this.analysis.redoBlocks(it.id, it.updated_at)) continue;
      const release = beginAdmit(this.core);
      let ok: boolean;
      try {
        ok = await this.q.enqueueIf({ workItemID: it.id, priority: it.priority, origin: { kind: OriginAuto } as protocol.Origin }, () => this.modes.admitAutoPull());
      } catch (err) {
        log(`daemon: drain enqueue ${it.id}: queue persist failed: ${(err as Error).message}`);
        continue;
      } finally {
        release();
      }
      if (!ok) return; // auto is off: nothing more may be enqueued
      budget--;
    }
  }

  /**
   * laneBinding (dev.31 REG-HOST, workflow-design §5.3 rule 1): what a bind of project's work item to lane carries —
   * the lane set over the AIHub's installs read now resolves its pin and its `exclusive` declaration. No pin when
   * this host cannot resolve the lane, the read fails, or AIHub has no registry (it refuses a re-bind naming a pin) —
   * the bind then goes on as before, and its first claim backfills one where AIHub keeps pins.
   */
  async laneBinding(project: string, lane: string): Promise<workflow.LaneBinding> {
    const none: workflow.LaneBinding = { pin: null, exclusive: false };
    if (this.cfg.workflowsDir === '' || lane === '') return none;
    let installed: workflow.InstalledLane[];
    try {
      const read = await this.publicLanes.fresh();
      if (!read.registry) return none;
      installed = read.lanes;
    } catch {
      return none;
    }
    let ws = '';
    try {
      ws = this.plan().workspaceFor(project);
    } catch {
      ws = '';
    }
    try {
      return workflow.bindingFor(workflow.LaneSet.forWorkspace(this.cfg.workflowsDir, ws, installed), lane);
    } catch {
      return none;
    }
  }

  /**
   * pinnedHashes: this Cell's share of the host's lane-cache keep set — its runtime's jobs and the unfinished capsules
   * of its workspaces (a blocked work item's included), public lanes only. The Host unions every serving Cell's.
   */
  pinnedHashes(): Promise<string[]> {
    let roots: string[] = [];
    try {
      roots = this.plan().workspaces().map((ws) => join(ws, 'capsules'));
    } catch {
      roots = [];
    }
    return cellPins(this.rt?.jobs.values() ?? [], roots);
  }

  /** Go reportUserLanes: a refused user lane is recorded once per lane and defect set. */
  reportUserLanes(): void {
    if (this.cfg.workflowsDir === '') return;
    void (async () => {
      const refused = new Set<string>();
      const record = async (ws: string, lane: string, dir: string, msgs: string[]): Promise<void> => {
        refused.add(dir);
        const text = msgs.join('\n');
        if (this.#userLaneRefused.get(dir) === text) return;
        this.#userLaneRefused.set(dir, text);
        this.host.log(`daemon: the user lane ${lane} of workspace ${ws} is refused and unavailable (the daemon runs on; a claim of a work item on it is refused):\n  ${msgs.join('\n  ')}`);
        await this.#append('', EvUserLaneRefused, { workspace: ws, lane, dir, errors: msgs });
      };
      for (const ws of this.plan().workspaces()) {
        const set = workflow.LaneSet.forWorkspace(this.cfg.workflowsDir, ws);
        let lanes: workflow.SetLane[];
        try {
          lanes = set.userLanes();
        } catch (err) {
          await record(ws, '', set.user, [`the user lanes root ${set.user} is unreadable: ${(err as Error).message}`]);
          continue;
        }
        for (const l of lanes) {
          if (l.errors.length === 0) continue;
          await record(ws, l.name, l.dir, l.errors.map((e) => workflow.contractErrorText(e)));
        }
      }
      for (const dir of [...this.#userLaneRefused.keys()]) if (!refused.has(dir)) this.#userLaneRefused.delete(dir);
    })().catch((err) => this.host.log(`daemon: user lanes: ${(err as Error).message}`));
  }

  // ---- the shutdown (Go shutdown.go, the W72 order) -------------------------------------------------------------

  /**
   * Go Shutdown, once (later callers wait for the first): (1) the shutting-down latch — every submit, analysis and
   * task entry refuses from here on; (2) the analysis queue stops and (3) the task manager's in-flight work ends,
   * OnTerminal writes and requeues included (face.close closes the manager); then the runtime: its entry closes and
   * the loops stop, every live agent tree is ended and its task repos' WIP pushed, (4) the actors drain on the same
   * deadline, observe drains, the state persists. The station socket closes after every Cell (the Host).
   * Resolves true when the runtime drained in time.
   */
  shutdown(cause: string): Promise<void> {
    this.#shutdown ??= this.#runShutdown(cause);
    return this.#shutdown;
  }

  /** The runtime drain ran out of the shutdown deadline (Go errRuntimeDrainTimeout). */
  drainTimedOut = false;

  async #runShutdown(cause: string): Promise<void> {
    const log = this.host.log;
    log(`daemon: shutdown: cause=${cause}`);
    this.modes.setShuttingDown();
    for (const t of this.#timers) clearInterval(t);
    this.#timers = [];
    await this.schedules.stop();
    // W72 2-3: the analysis queue stops and the task manager's in-flight work ends (OnTerminal writes included)
    await this.analysis.close();
    // the runtime's entry closes; the loops and every driver (their signal is the run signal) stop
    this.facade.close();
    this.runCtl.abort();
    const deadline = AbortSignal.timeout(wipLimitMs);
    await Promise.all(this.facade.list().map(async (ji) => {
      if (ji.agent === null || ji.state === StateSealing || ji.state === StateDone) return;
      try {
        await terminateAgentHandle(ji.agent, 10_000);
      } catch (err) {
        log(`daemon: ${ji.workItem}: agent tree teardown incomplete: ${(err as Error).message} — WIP snapshot skipped (the old writer may still be alive)`);
        return;
      }
      await this.facade.saveTaskWIP(deadline, ji.workItem);
    }));
    // W72 4: the runtime actors' accepted operations run to their end, on the same deadline
    try {
      await this.facade.drain(deadline);
    } catch (err) {
      this.drainTimedOut = true;
      log(`daemon: shutdown: the runtime's actors did not stop within ${wipLimitMs / 1000}s: ${(err as Error).message} — the data-dir lock is kept until they do`);
    }
    await Promise.race([Promise.all([this.#rtDone, ...this.#claims]), new Promise((r) => setTimeout(r, obsDrainLimitMs).unref())]);
    if (this.#obsDone !== null) {
      const t = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), obsDrainLimitMs).unref());
      if ((await Promise.race([this.#obsDone.then(() => 'done' as const), t])) === 'timeout') log(`daemon: shutdown: the observe lane did not stop within ${obsDrainLimitMs / 1000}s`);
    }
    await this.facade.persist().catch((err) => log(`daemon: state.json persist failed: ${(err as Error).message}`));
    await this.leases?.drained().catch(() => {});
    this.#stoppedResolve();
  }

  /** The runtime drain after a timed-out shutdown (the data-dir lock waits for it). */
  drainForever(): Promise<void> {
    return this.facade.drain(new AbortController().signal).catch(() => {});
  }

  // ---- the status (Go routes.go statusJobs, statusSnapshot) -----------------------------------------------------

  /** Go statusJobs: the jobs[] bookkeeping and the running-slot count. */
  async statusJobs(): Promise<[cli.StatusJob[], number]> {
    const [rows, running] = await this.#jobRows();
    return [rows.map((r) => r.status), running];
  }

  /** The heartbeat's live jobs (FLEET, dev.31): GET /status's rows projected (live.ts), no state of their own. */
  async liveJobs(): Promise<api.MachineLiveJob[]> {
    const [rows] = await this.#jobRows();
    return rows.map(liveJob);
  }

  /** The heartbeat's live slots: GET /status's queue (max, running, pending) and this Cell's tasks (limit, running). */
  async liveSlots(): Promise<api.MachineLiveSlots> {
    const t = await this.tasks.summarize();
    return { max: this.q.maxConcurrent(), busy: this.occupiedSlots().size, pending: this.q.lenPending(), tasks_max: t.limit, tasks_busy: t.running };
  }

  /** statusJobs' rows: each job's /status row with the execution.json reading and the dispatch it came from. */
  async #jobRows(): Promise<[LiveRow[], number]> {
    const now = this.host.now();
    const faces = await execFaces(this.jobsCell, now);
    const activity = await this.obs.activities();
    const jobs: LiveRow[] = [];
    let running = 0;
    for (const ji of this.facade.list()) {
      if (ji.state !== StatePaused && !this.verifyQ.queuedFor(ji.workItem)) running++;
      const sj: cli.StatusJob = {
        work_item_id: ji.workItem,
        status: ji.state,
        spawn_n: ji.spawnN,
      } as cli.StatusJob;
      if (ji.slug !== '') sj.slug = ji.slug;
      if (ji.sessionFingerprint !== '') sj.session_fingerprint = ji.sessionFingerprint;
      if (ji.agentPID !== 0) sj.agent_pid = ji.agentPID;
      if (ji.origin !== null) sj.origin = ji.origin;
      if (ji.pauseSettled) sj.pause_settled = true;
      const face = faces.get(ji.workItem);
      if (face !== undefined) {
        if (face.retryInMs > 0) {
          sj.retry_in_sec = Math.ceil(face.retryInMs / 1000);
          sj.retry_cause = face.retryCause;
        }
      }
      const vq = this.verifyQ.statusFace(ji.workItem);
      if (vq !== null) sj.verify_queue = vq;
      const act = activity.get(ji.workItem);
      if (act !== undefined && act.inDispatch) {
        if (act.candidate) sj.candidate = act.candidate;
        if (act.stepStartedAt) sj.step_age_sec = Math.floor((now.getTime() - act.stepStartedAt.getTime()) / 1000);
        if (act.lastWorkAt) sj.last_work_ago_sec = Math.floor((now.getTime() - act.lastWorkAt.getTime()) / 1000);
        if (act.waitCalls > 0) {
          sj.wait_calls = act.waitCalls;
          sj.wait_seconds = act.waitSeconds;
        }
        if (act.context) sj.context = act.context;
      }
      jobs.push({ status: sj, face: face ?? null, act: act ?? null });
    }
    return [jobs, running];
  }
}

// ---- package helpers ------------------------------------------------------------------------------------------------

/** Go needsOperatorError: a Cell start failure only an operator can fix (the station exits ENGINE_EXIT.NEEDS_OPERATOR). */
export class NeedsOperatorError extends Error {
  override readonly name = 'NeedsOperatorError';
}

/** Go interruptedFromCause: the recovery lane's cause → the driver's interrupted-dispatch archive. */
export function interruptedFromCause(cause: string): driver.InterruptedDispatch | null {
  if (cause === '' || cause === CauseOperatorAttach) return null;
  return { detail: cause, bookWall: !lifecycleCause(cause) };
}

/** The error and its cause chain. */
function causeChain(err: unknown): unknown[] {
  const out: unknown[] = [];
  for (let e: unknown = err; e !== undefined && e !== null && out.length < 16; e = (e as { cause?: unknown }).cause) out.push(e);
  return out;
}

/** Go authDenied: a ready-queue error of the authorization class (401/403/404). */
function authDenied(err: unknown): boolean {
  const s = (err as { httpStatus?: number }).httpStatus;
  return s === 401 || s === 403 || s === 404;
}

/** Go (*workflow.Lane).RequiresAcceptance (a lane that cannot be read requires acceptance). */
function requiresAcceptance(lane: workflow.Lane | null): boolean {
  return lane === null ? true : lane.requiresAcceptance();
}

/** Go checkInstalledLanes: every lane of the workflows dir loads, else the error naming every defect. */
export async function checkInstalledLanes(dir: string): Promise<void> {
  if (dir === '') return;
  let lanes: string[];
  try {
    lanes = workflow.laneDirs(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error(`daemon: the workflows dir ${dir} is unreadable: ${(err as Error).message}`);
  }
  const bad: string[] = [];
  for (const l of lanes) {
    const { errors } = workflow.load(l);
    if (errors.length > 0) bad.push(workflow.asLoadError(l, errors)!.message);
  }
  if (bad.length > 0) {
    throw new Error(`daemon: the installed lanes do not load under workflow contract ${workflow.ContractVersion} — a release defect; the daemon does not start (\`pf workflows validate\` prints the same report):\n${bad.join('\n')}`);
  }
}

/** E2 claimRepoNames over a bare hub (the analysis face's port). */
async function claimRepoNamesOf(hub: AihubClient, wi: string, project: string): Promise<string[] | null> {
  return claimRepoNames({ hub } as Pick<JobsCell, 'hub'>, wi, project);
}

/** E5 faceAvailable, read lazily. */
function faceAvailableOf(core: CellCore): boolean {
  return core.machineKey !== null && core.face !== null && (core.face as { available?: boolean }).available === true;
}

export { dirname };
